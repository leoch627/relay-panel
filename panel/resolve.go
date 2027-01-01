package main

import (
	"context"
	"log"
	"net"
	"slices"
	"strings"
	"sync"
	"time"
)

// tcp_pool 只在启动时解析一次落地域名。落地换 IP（DDNS、换机）后实例会一直连旧地址，
// 所以被控端定时重新解析，确认地址已更换时只重启受影响的那条规则。
const (
	resolveInterval    = 30 * time.Second
	resolveTimeout     = 5 * time.Second
	resolveMinRestarts = 5 * time.Minute // 同一规则两次因换 IP 重启的最短间隔，防止轮换解析的域名反复断线
)

// resolvedTarget 是实例启动时落地域名对应的地址，随状态文件保存，被控端重启后仍能发现期间的变化。
type resolvedTarget struct {
	Host     string   `json:"host"`
	Revision int64    `json:"revision"`
	IPs      []string `json:"ips"`
}

type remoteResolver struct {
	lookup    func(host string) ([]string, error)
	mu        sync.Mutex
	running   bool
	last      time.Time
	results   map[string][]string // 域名 -> 最近一轮结果，取走即清空
	pending   map[string][]string // 规则 -> 上一轮看到的新地址，连续两轮一致才算更换
	restarted map[string]time.Time
}

func newRemoteResolver() *remoteResolver {
	return &remoteResolver{
		lookup:    lookupHost,
		pending:   map[string][]string{},
		restarted: map[string]time.Time{},
	}
}

func lookupHost(host string) ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), resolveTimeout)
	defer cancel()
	return net.DefaultResolver.LookupHost(ctx, host)
}

// ruleRemoteDomain 返回规则的落地域名；落地是 IP（含隧道规则的 127.0.0.1）时返回空。
func ruleRemoteDomain(r nodeRulePayload) string {
	for _, line := range strings.Split(r.Env, "\n") {
		if host, ok := strings.CutPrefix(line, "REMOTE_IP="); ok {
			if host = strings.TrimSpace(host); net.ParseIP(host) == nil {
				return host
			}
			return ""
		}
	}
	return ""
}

// poll 取走上一轮结果，并按间隔在后台开始新一轮；慢 DNS 不阻塞配置拉取和配额巡检。
func (r *remoteResolver) poll(hosts []string) map[string][]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	results := r.results
	r.results = nil
	if r.running || len(hosts) == 0 || time.Since(r.last) < resolveInterval {
		return results
	}
	r.running, r.last = true, time.Now()
	go func() {
		out := map[string][]string{}
		for _, host := range hosts {
			ips, err := r.lookup(host)
			if err != nil || len(ips) == 0 {
				continue // 解析失败不代表换了 IP，保持现状
			}
			ips = slices.Clone(ips)
			slices.Sort(ips)
			out[host] = slices.Compact(ips)
		}
		r.mu.Lock()
		r.results, r.running = out, false
		r.mu.Unlock()
	}()
	return results
}

func sharesIP(a, b []string) bool {
	return slices.ContainsFunc(a, func(ip string) bool { return slices.Contains(b, ip) })
}

// refreshRemotes 在 reconcile 之后调用，返回状态是否有变化。
func (s *Slave) refreshRemotes(pr *pullResponse, st *slaveState) bool {
	if s.resolver == nil || s.run.DryRun {
		return false
	}
	active := map[string]nodeRulePayload{}
	var hosts []string
	for _, r := range pr.Rules {
		_, blocked := st.QuotaStops[r.Tag]
		revision, applied := st.Applied[r.Tag]
		host := ruleRemoteDomain(r)
		if host == "" || r.Desired == "stopped" || blocked || !applied || revision != r.Revision {
			continue
		}
		active[r.Tag] = r
		if !slices.Contains(hosts, host) {
			hosts = append(hosts, host)
		}
	}
	changed := false
	for tag := range st.Resolved {
		if _, ok := active[tag]; !ok {
			delete(st.Resolved, tag)
			delete(s.resolver.pending, tag)
			changed = true
		}
	}
	results := s.resolver.poll(hosts)
	for tag, r := range active {
		host := ruleRemoteDomain(r)
		ips := results[host]
		if len(ips) == 0 {
			continue
		}
		if st.Resolved == nil {
			st.Resolved = map[string]resolvedTarget{}
		}
		now := resolvedTarget{Host: host, Revision: r.Revision, IPs: ips}
		base, ok := st.Resolved[tag]
		if !ok || base.Host != host || base.Revision != r.Revision {
			st.Resolved[tag] = now // 规则刚应用，实例启动时已用当前地址
			delete(s.resolver.pending, tag)
			changed = true
			continue
		}
		if sharesIP(base.IPs, ips) {
			delete(s.resolver.pending, tag)
			continue
		}
		if !sharesIP(s.resolver.pending[tag], ips) {
			s.resolver.pending[tag] = ips
			continue
		}
		if time.Since(s.resolver.restarted[tag]) < resolveMinRestarts {
			continue
		}
		log.Printf("[slave] 实例 %s 的落地 %s 已换 IP（%s -> %s），重启实例", tag, host,
			strings.Join(base.IPs, ","), strings.Join(ips, ","))
		s.resolver.restarted[tag] = time.Now()
		if err := s.mgr.RestartRule(tag); err != nil {
			log.Printf("[slave] 重启实例 %s 失败: %v", tag, err)
			continue
		}
		delete(s.resolver.pending, tag)
		st.Resolved[tag] = now
		changed = true
	}
	return changed
}

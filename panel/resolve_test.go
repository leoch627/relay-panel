package main

import (
	"errors"
	"testing"
	"time"
)

type resolveHarness struct {
	t        *testing.T
	s        *Slave
	st       slaveState
	pr       pullResponse
	ips      map[string][]string
	restarts []string
	fail     bool
}

func (h *resolveHarness) RestartRule(tag string) error {
	if h.fail {
		return errors.New("boom")
	}
	h.restarts = append(h.restarts, tag)
	return nil
}
func (h *resolveHarness) StopRule(string) error    { return nil }
func (h *resolveHarness) DeleteUnit(string) error  { return nil }
func (h *resolveHarness) Status(string) UnitStatus { return UnitStatus{} }

func domainRule(tag, host string, rev int64) nodeRulePayload {
	return nodeRulePayload{Tag: tag, Revision: rev, Desired: "running", Env: "LOCAL_IP=0.0.0.0\nREMOTE_IP=" + host + "\nREMOTE_TCP_PORT=443\n"}
}

func newResolveHarness(t *testing.T, rules ...nodeRulePayload) *resolveHarness {
	h := &resolveHarness{t: t, ips: map[string][]string{}, pr: pullResponse{Rules: rules}}
	h.st = slaveState{Applied: map[string]int64{}, QuotaStops: map[string]quotaStop{}}
	for _, r := range rules {
		h.st.Applied[r.Tag] = r.Revision
	}
	h.newAgent()
	return h
}

func (h *resolveHarness) newAgent() {
	res := newRemoteResolver()
	res.lookup = func(host string) ([]string, error) {
		if ips := h.ips[host]; len(ips) > 0 {
			return ips, nil
		}
		return nil, errors.New("no such host")
	}
	h.s = &Slave{run: &Runner{}, mgr: h, resolver: res}
}

// round 完成一轮解析并让主循环处理结果。
func (h *resolveHarness) round() {
	h.t.Helper()
	r := h.s.resolver
	r.mu.Lock()
	r.last = time.Time{}
	r.mu.Unlock()
	h.s.refreshRemotes(&h.pr, &h.st)
	for deadline := time.Now().Add(2 * time.Second); ; time.Sleep(time.Millisecond) {
		r.mu.Lock()
		running := r.running
		r.last = time.Now()
		r.mu.Unlock()
		if !running {
			break
		}
		if time.Now().After(deadline) {
			h.t.Fatal("解析未完成")
		}
	}
	h.s.refreshRemotes(&h.pr, &h.st)
}

func (h *resolveHarness) want(n int) {
	h.t.Helper()
	if len(h.restarts) != n {
		h.t.Fatalf("重启次数 = %v，期望 %d", h.restarts, n)
	}
}

func TestResolveRestartsOnlyChangedRule(t *testing.T) {
	h := newResolveHarness(t, domainRule("a", "a.test", 1), domainRule("b", "b.test", 1), domainRule("ip", "192.0.2.9", 1))
	h.ips["a.test"], h.ips["b.test"] = []string{"192.0.2.1"}, []string{"192.0.2.2"}
	h.round()
	h.round()
	h.want(0)
	h.ips["a.test"] = []string{"192.0.2.3"}
	h.round()
	h.want(0) // 一轮不算，避免偶发错误应答
	h.round()
	h.want(1)
	if h.restarts[0] != "a" || h.st.Resolved["a"].IPs[0] != "192.0.2.3" {
		t.Fatalf("重启了 %v，状态 %+v", h.restarts, h.st.Resolved)
	}
	h.round()
	h.want(1)
	if _, ok := h.st.Resolved["ip"]; ok {
		t.Fatal("IP 落地不应进入解析")
	}
}

func TestResolveIgnoresFailureAndOverlap(t *testing.T) {
	h := newResolveHarness(t, domainRule("a", "a.test", 1))
	h.ips["a.test"] = []string{"192.0.2.1", "192.0.2.2"}
	h.round()
	h.ips["a.test"] = nil
	h.round()
	h.round()
	h.ips["a.test"] = []string{"192.0.2.2", "192.0.2.4"}
	h.round()
	h.round()
	h.want(0)
}

func TestResolveSurvivesAgentRestartAndRateLimits(t *testing.T) {
	h := newResolveHarness(t, domainRule("a", "a.test", 1))
	h.ips["a.test"] = []string{"192.0.2.1"}
	h.round()
	h.newAgent() // 被控端重启期间换了 IP
	h.ips["a.test"] = []string{"192.0.2.3"}
	h.round()
	h.round()
	h.want(1)
	h.ips["a.test"] = []string{"192.0.2.5"}
	h.round()
	h.round()
	h.want(1) // 间隔内不再重启
	h.s.resolver.restarted["a"] = time.Now().Add(-resolveMinRestarts)
	h.round()
	h.want(2)
}

func TestResolveSkipsStoppedQuotaAndNewRevision(t *testing.T) {
	stopped := domainRule("s", "a.test", 1)
	stopped.Desired = "stopped"
	h := newResolveHarness(t, stopped, domainRule("q", "a.test", 1), domainRule("e", "a.test", 1))
	h.st.QuotaStops["q"] = quotaStop{}
	h.ips["a.test"] = []string{"192.0.2.1"}
	h.round()
	if len(h.st.Resolved) != 1 {
		t.Fatalf("状态 %+v", h.st.Resolved)
	}
	// 规则被编辑后由 reconcile 重启，已用新地址，不应再重启一次
	h.pr.Rules[2].Revision, h.st.Applied["e"] = 2, 2
	h.ips["a.test"] = []string{"192.0.2.3"}
	h.round()
	h.round()
	h.want(0)
}

func TestResolveRetriesFailedRestart(t *testing.T) {
	h := newResolveHarness(t, domainRule("a", "a.test", 1))
	h.ips["a.test"] = []string{"192.0.2.1"}
	h.round()
	h.ips["a.test"] = []string{"192.0.2.3"}
	h.fail = true
	h.round()
	h.round()
	h.fail = false
	h.s.resolver.restarted["a"] = time.Time{}
	h.round()
	h.want(1)
}

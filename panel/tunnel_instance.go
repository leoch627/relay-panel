package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// 隧道实例以本程序的 -tunnel-config 子模式运行：systemd 节点为 relay-tunnel@<实例>.service，
// 直跑节点为代理的子进程。独立进程让代理在线升级、重启时隧道连接不中断。

const (
	tunnelModeEntry = "entry"
	tunnelModeExit  = "exit"

	// 出口服务端的实例名带点，不会与规则标签（[A-Za-z0-9_-]）重名
	tunnelExitInstance = "tunnel.exit"
	tunnelUnitPrefix   = "relay-tunnel@"
)

type tunnelInstanceConfig struct {
	Mode      string `json:"mode"`
	Listen    string `json:"listen"`
	Password  string `json:"password"`
	ExitAddr  string `json:"exit_addr,omitempty"`
	CertPEM   string `json:"cert_pem,omitempty"`
	TCPTarget string `json:"tcp_target,omitempty"`
	UDPTarget string `json:"udp_target,omitempty"`
	CertFile  string `json:"cert_file,omitempty"`
	KeyFile   string `json:"key_file,omitempty"`
}

func tunnelConfigPath(confDir, instance string) string {
	return filepath.Join(confDir, instance+".tunnel.json")
}

func entryInstanceConfig(p *tunnelPayload) *tunnelInstanceConfig {
	return &tunnelInstanceConfig{
		Mode:      tunnelModeEntry,
		Listen:    net.JoinHostPort("127.0.0.1", strconv.Itoa(p.LocalPort)),
		Password:  p.Password,
		ExitAddr:  p.ExitAddr,
		CertPEM:   p.CertPEM,
		TCPTarget: p.TCPTarget,
		UDPTarget: p.UDPTarget,
	}
}

func marshalTunnelConfig(c *tunnelInstanceConfig) []byte {
	data, _ := json.MarshalIndent(c, "", "  ")
	return append(data, '\n')
}

// RunTunnelInstance 是 -tunnel-config 子模式入口，正常情况下不返回。
func RunTunnelInstance(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var cfg tunnelInstanceConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return fmt.Errorf("解析隧道配置 %s 失败: %w", path, err)
	}
	switch cfg.Mode {
	case tunnelModeEntry:
		e, err := NewTunnelEntry(&cfg)
		if err != nil {
			return err
		}
		return e.Serve()
	case tunnelModeExit:
		x, err := NewTunnelExit(&cfg)
		if err != nil {
			return err
		}
		return x.Serve()
	}
	return fmt.Errorf("未知隧道模式 %q", cfg.Mode)
}

// ensureTunnelCert 返回出口节点的自签证书（PEM），不存在时生成。证书只用于隧道：
// SAN 固定为 tunnelServerName，中转端按主控转发的这张证书做固定校验。
func ensureTunnelCert(certFile, keyFile string) (string, error) {
	if data, err := os.ReadFile(certFile); err == nil {
		if _, kerr := os.Stat(keyFile); kerr == nil {
			if block, _ := pem.Decode(data); block != nil && block.Type == "CERTIFICATE" {
				if c, perr := x509.ParseCertificate(block.Bytes); perr == nil && time.Now().Before(c.NotAfter) {
					return string(data), nil
				}
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		return "", err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: tunnelServerName},
		DNSNames:              []string{tunnelServerName},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.AddDate(20, 0, 0),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return "", err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(certFile), 0o700); err != nil {
		return "", err
	}
	if err := writeFileAtomic(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		return "", err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := writeFileAtomic(certFile, certPEM, 0o644); err != nil {
		return "", err
	}
	return string(certPEM), nil
}

// tunnelServiceTemplate 是隧道实例的 systemd 模板，ExecStart 指向节点代理自身。
func tunnelServiceTemplate(selfBin, confDir string) string {
	esc := func(s string) string { return strings.NewReplacer("%", "%%", "$", "$$").Replace(s) }
	conf := strconv.Quote(esc(confDir) + "/%i.tunnel.json")
	return "[Unit]\nDescription=Relay Panel TLS tunnel (%i)\nWants=network-online.target\nAfter=network-online.target\n\n" +
		"[Service]\nExecStart=" + strconv.Quote(esc(selfBin)) + " -tunnel-config " + conf + "\n" +
		"LimitNOFILE=1048576\nRestart=always\nRestartSec=3\nUser=root\n\n[Install]\nWantedBy=multi-user.target\n"
}

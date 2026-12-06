package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"
)

type answers map[string][]netip.Addr

func (d answers) LookupNetIP(_ context.Context, family, host string) ([]netip.Addr, error) {
	if !strings.HasSuffix(host, ".") {
		return nil, errors.New("query must remain absolute")
	}
	return d[family], nil
}

type fixturePeer struct {
	net.Conn
	peer string
}

func (c fixturePeer) RemoteAddr() net.Addr { return &net.TCPAddr{IP: net.ParseIP(c.peer), Port: 443} }

func TestPublicAddressPolicy(t *testing.T) {
	for _, address := range []string{"127.0.0.1", "169.254.169.254", "168.63.129.16", "100.64.0.1", "192.168.10.2", "::1", "fc00::1", "fe80::1", "::ffff:8.8.8.8", "2002::1", "3fff::1"} {
		if publicAddress(netip.MustParseAddr(address)) {
			t.Errorf("accepted reserved address %s", address)
		}
	}
	for _, address := range []string{"104.16.0.1", "185.199.108.153", "2606:4700::1"} {
		if !publicAddress(netip.MustParseAddr(address)) {
			t.Errorf("rejected public address %s", address)
		}
	}
	for _, input := range []string{"file:///a", "https://127.0.0.1/", "https://2130706433/", "https://[::1]/", "https://metadata.google.internal/", "https://user@example.com/", "https://example.com:8080/", "https://example.com/?page=1&page=2"} {
		if _, err := targetURL(input); err == nil {
			t.Errorf("accepted invalid URL %s", input)
		}
	}
}

func TestPinnedTLSAndRedirect(t *testing.T) {
	const ip = "104.16.0.1"
	token := strings.Repeat("x", 40)
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS.ServerName != "example.com" || r.Host != "example.com" || r.Header.Get("Authorization") != "" {
			t.Errorf("unexpected upstream authority or authentication")
		}
		w.Header().Set("Location", "/next")
		w.WriteHeader(302)
	}))
	defer upstream.Close()
	roots := x509.NewCertPool()
	roots.AddCert(upstream.Certificate())
	g := gateway{token: token, dns: answers{"ip4": {netip.MustParseAddr(ip)}},
		roots: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}, slots: make(chan struct{}, 2)}
	dials := 0
	g.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		dials++
		if address != ip+":443" {
			t.Errorf("dial did not use validated literal %s", address)
		}
		conn, err := (&net.Dialer{}).DialContext(ctx, network, upstream.Listener.Addr().String())
		if err != nil {
			return nil, err
		}
		return fixturePeer{conn, ip}, nil
	}
	audit := func(host, name string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "https://gateway.test/v1/fetch", strings.NewReader(`{"url":"https://`+host+`/","kind":"page"}`))
		req.Header.Set("Authorization", "Bearer "+name)
		w := httptest.NewRecorder()
		g.ServeHTTP(w, req)
		return w
	}
	response := audit("example.com", token)
	if response.Code != 200 || response.Header().Get("X-Audit-Status") != "302" || response.Header().Get("X-Audit-Location") != "/next" || dials != 1 {
		t.Fatalf("redirect was not returned as a single pinned hop: %d %d %v", response.Code, dials, response.Header())
	}
	if response := audit("incorrect.com", token); response.Code != 502 || dials != 2 {
		t.Fatalf("hostname mismatch yielded %d, dials %d", response.Code, dials)
	}
	g.dns = answers{"ip4": {netip.MustParseAddr(ip)}, "ip6": {netip.MustParseAddr("fc00::1")}}
	if response := audit("example.com", token); response.Code != 422 || dials != 2 {
		t.Fatalf("mixed DNS yielded %d, dials %d", response.Code, dials)
	}
	if response := audit("example.com", "bad"); response.Code != 401 || dials != 2 {
		t.Fatalf("unauthenticated call yielded %d, dials %d", response.Code, dials)
	}
}

func TestPublicSmoke(t *testing.T) {
	if os.Getenv("AUDIT_PUBLIC_SMOKE") != "1" {
		t.Skip("opt in to bounded real public requests")
	}
	token := strings.Repeat("s", 40)
	g := gateway{token: token, dns: net.DefaultResolver, dial: (&net.Dialer{}).DialContext,
		roots: &tls.Config{MinVersion: tls.VersionTLS12}, slots: make(chan struct{}, 2)}
	for _, host := range []string{"marketapro.com", "vivamediacreative.com", "sxf.si", "relationship.sbs", "example.com", "www.cloudflare.com"} {
		t.Run(host, func(t *testing.T) {
			start := time.Now()
			request := httptest.NewRequest("POST", "https://gateway.test/v1/fetch", strings.NewReader(`{"url":"https://`+host+`/robots.txt","kind":"robots"}`))
			request.Header.Set("Authorization", "Bearer "+token)
			writer := httptest.NewRecorder()
			g.ServeHTTP(writer, request)
			t.Logf("gateway status %d, upstream status %s, inspected bytes %d, elapsed %s", writer.Code, writer.Header().Get("X-Audit-Status"), writer.Body.Len(), time.Since(start))
			if writer.Code != 200 {
				t.Errorf("gateway failure: %s", writer.Body.String())
			}
		})
	}
}

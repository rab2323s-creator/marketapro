package main

import (
	"compress/gzip"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxBody = 262145
const agent = "MarketAProBot/2.0 (+https://marketapro.com/tools/seo-analyzer/)"

var errDestination = errors.New("destination_unsupported")
var hostPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)
var reserved = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"), netip.MustParsePrefix("168.63.129.16/32"), netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"), netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("224.0.0.0/3"),
	netip.MustParsePrefix("2001::/23"), netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}
var globalV6 = netip.MustParsePrefix("2000::/3")
var allowedHeaders = []string{"Content-Type", "Content-Encoding", "Content-Length", "Location", "Link", "Cache-Control",
	"X-Robots-Tag", "Cf-Cache-Status", "Strict-Transport-Security", "Content-Security-Policy", "X-Content-Type-Options",
	"X-Frame-Options", "Referrer-Policy", "Retry-After"}

func publicAddress(ip netip.Addr) bool {
	if !ip.IsValid() || ip.Zone() != "" || ip.Is4In6() || (!ip.Is4() && !globalV6.Contains(ip)) {
		return false
	}
	for _, prefix := range reserved {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func targetURL(value string) (*url.URL, error) {
	if len(value) > 1500 || strings.ContainsAny(value, "\\ \r\n\t") {
		return nil, errDestination
	}
	u, err := url.Parse(value)
	if err != nil || u.Opaque != "" || u.User != nil || u.Fragment != "" || (u.Scheme != "https" && u.Scheme != "http") {
		return nil, errDestination
	}
	host := u.Host
	if len(host) > 253 || !hostPattern.MatchString(host) {
		return nil, errDestination
	}
	tld := host[strings.LastIndexByte(host, '.')+1:]
	if tld[0] < 'a' || tld[0] > 'z' {
		return nil, errDestination
	}
	for _, suffix := range []string{".local", ".localhost", ".internal", ".home.arpa", ".test", ".invalid", ".onion", ".workers.dev"} {
		if strings.HasSuffix(host, suffix) {
			return nil, errDestination
		}
	}
	if u.RawQuery != "" {
		key, val, ok := strings.Cut(u.RawQuery, "=")
		page, err := strconv.Atoi(val)
		if !ok || (key != "page" && key != "paged") || err != nil || page < 1 || page > 100 || strconv.Itoa(page) != val {
			return nil, errDestination
		}
	}
	return u, nil
}

type resolver interface {
	LookupNetIP(context.Context, string, string) ([]netip.Addr, error)
}
type connector func(context.Context, string, string) (net.Conn, error)

func pin(ctx context.Context, dns resolver, host string) ([]netip.Addr, error) {
	type result struct {
		family    string
		addresses []netip.Addr
		err       error
	}
	replies := make(chan result, 2)
	for _, family := range []string{"ip4", "ip6"} {
		go func(family string) {
			addresses, err := dns.LookupNetIP(ctx, family, host+".")
			replies <- result{family, addresses, err}
		}(family)
	}
	var ipv4, ipv6 []netip.Addr
	for range 2 {
		reply := <-replies
		if reply.err != nil {
			var dnsError *net.DNSError
			if errors.As(reply.err, &dnsError) && dnsError.IsNotFound {
				continue
			}
			return nil, reply.err
		}
		for _, ip := range reply.addresses {
			if reply.family == "ip4" {
				ip = ip.Unmap()
			}
			if !publicAddress(ip) || (reply.family == "ip4") != ip.Is4() {
				return nil, errDestination
			}
			if ip.Is4() {
				ipv4 = append(ipv4, ip)
			} else {
				ipv6 = append(ipv6, ip)
			}
		}
	}
	if len(ipv4)+len(ipv6) == 0 || len(ipv4)+len(ipv6) > 32 {
		return nil, errDestination
	}
	// Try both families within the same overall deadline when both are available.
	addrs := make([]netip.Addr, 0, len(ipv4)+len(ipv6))
	for i := 0; i < len(ipv4) || i < len(ipv6); i++ {
		if i < len(ipv4) {
			addrs = append(addrs, ipv4[i])
		}
		if i < len(ipv6) {
			addrs = append(addrs, ipv6[i])
		}
	}
	return addrs, nil
}

func pinnedDial(dial connector, host string, port string, ips []netip.Addr) connector {
	return func(ctx context.Context, network, requested string) (net.Conn, error) {
		if requested != net.JoinHostPort(host, port) || network != "tcp" {
			return nil, errDestination
		}
		var last error = errDestination
		for i, ip := range ips {
			if i >= 3 || ctx.Err() != nil {
				break
			}
			if !publicAddress(ip) {
				return nil, errDestination
			}
			attempt, cancel := context.WithTimeout(ctx, 600*time.Millisecond)
			conn, err := dial(attempt, "tcp", net.JoinHostPort(ip.String(), port))
			cancel()
			if err != nil {
				last = err
				continue
			}
			peer, err := netip.ParseAddrPort(conn.RemoteAddr().String())
			if err != nil || peer.Addr() != ip || strconv.Itoa(int(peer.Port())) != port {
				_ = conn.Close()
				return nil, errDestination
			}
			return conn, nil
		}
		return nil, last
	}
}

type budget struct {
	sync.Mutex
	minute, day  int64
	total, daily int
	hosts        map[string]int
}

func (b *budget) allow(host string, now time.Time) bool {
	b.Lock()
	defer b.Unlock()
	minute, day := now.Unix()/60, now.Unix()/86400
	if minute != b.minute || b.hosts == nil {
		b.minute, b.total, b.hosts = minute, 0, make(map[string]int)
	}
	if day != b.day {
		b.day, b.daily = day, 0
	}
	if b.total >= 100 || b.daily >= 8000 || b.hosts[host] >= 30 {
		return false
	}
	b.total++
	b.daily++
	b.hosts[host]++
	return true
}

type gateway struct {
	token  string
	dns    resolver
	dial   connector
	roots  *tls.Config
	slots  chan struct{}
	budget budget
}

func respond(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": code})
}
func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.URL.Path != "/v1/fetch" || r.Method != http.MethodPost {
		respond(w, 404, "not_found")
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+g.token)) != 1 {
		respond(w, 401, "unauthorized")
		return
	}
	select {
	case g.slots <- struct{}{}:
		defer func() { <-g.slots }()
	default:
		respond(w, 429, "egress_quota")
		return
	}
	input := struct {
		URL  string `json:"url"`
		Kind string `json:"kind"`
	}{}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
		respond(w, 400, "invalid_request")
		return
	}
	u, err := targetURL(input.URL)
	if err != nil {
		respond(w, 422, "destination_unsupported")
		return
	}
	accepts := map[string]string{"page": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
		"robots": "text/plain,*/*;q=0.1", "sitemap": "application/xml,text/xml,*/*;q=0.1"}
	accept := accepts[input.Kind]
	if accept == "" {
		respond(w, 400, "invalid_request")
		return
	}
	host := u.Hostname()
	if !g.budget.allow(strings.TrimPrefix(host, "www."), time.Now()) {
		respond(w, 429, "egress_quota")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3200*time.Millisecond)
	defer cancel()
	ips, err := pin(ctx, g.dns, host)
	if err != nil {
		if errors.Is(err, errDestination) {
			respond(w, 422, "destination_unsupported")
		} else {
			respond(w, 502, "dns_unavailable")
		}
		return
	}
	port := "80"
	if u.Scheme == "https" {
		port = "443"
	}
	tlsConfig := g.roots.Clone()
	tlsConfig.ServerName = host
	transport := &http.Transport{DialContext: pinnedDial(g.dial, host, port, ips), TLSClientConfig: tlsConfig,
		DisableKeepAlives: true, DisableCompression: true, TLSHandshakeTimeout: 1200 * time.Millisecond,
		ResponseHeaderTimeout: 1600 * time.Millisecond, MaxResponseHeaderBytes: 32768}
	defer transport.CloseIdleConnections()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		respond(w, 422, "destination_unsupported")
		return
	}
	request.Header.Set("Accept", accept)
	request.Header.Set("User-Agent", agent)
	request.Header.Set("Accept-Encoding", "identity")
	response, err := transport.RoundTrip(request)
	if err != nil {
		if ctx.Err() != nil {
			respond(w, 504, "timeout")
		} else {
			respond(w, 502, "upstream_unavailable")
		}
		return
	}
	defer response.Body.Close()
	var body io.Reader = response.Body
	encoding := strings.ToLower(strings.TrimSpace(response.Header.Get("Content-Encoding")))
	if encoding == "gzip" {
		gzipBody, err := gzip.NewReader(io.LimitReader(body, maxBody))
		if err != nil {
			respond(w, 502, "upstream_unavailable")
			return
		}
		defer gzipBody.Close()
		body = gzipBody
	} else if encoding != "" && encoding != "identity" {
		respond(w, 502, "upstream_encoding_unsupported")
		return
	}
	payload, err := io.ReadAll(io.LimitReader(body, maxBody))
	if err != nil {
		respond(w, 502, "upstream_unavailable")
		return
	}
	for _, key := range allowedHeaders {
		value := strings.Join(response.Header.Values(key), ", ")
		if len(value) > 0 && len(value) <= 2048 {
			w.Header().Set("X-Audit-"+key, value)
		}
	}
	w.Header().Set("X-Audit-Status", strconv.Itoa(response.StatusCode))
	w.Header().Set("Content-Type", "application/octet-stream")
	w.WriteHeader(200)
	// One extra byte lets the Worker distinguish an exact-size document from truncation.
	_, _ = w.Write(payload)
}

func main() {
	token := os.Getenv("EGRESS_TOKEN")
	if len(token) < 32 || len(token) > 256 || strings.TrimSpace(token) != token {
		log.Fatal("configure a 32-byte or longer EGRESS_TOKEN")
	}
	cert, key := os.Getenv("EGRESS_CERT"), os.Getenv("EGRESS_KEY")
	if cert == "" || key == "" {
		log.Fatal("configure EGRESS_CERT and EGRESS_KEY")
	}
	listen := os.Getenv("EGRESS_LISTEN")
	if listen == "" {
		listen = ":8443"
	}
	g := &gateway{token: token, dns: net.DefaultResolver, dial: (&net.Dialer{}).DialContext,
		roots: &tls.Config{MinVersion: tls.VersionTLS12}, slots: make(chan struct{}, 12)}
	server := &http.Server{Addr: listen, Handler: g, ReadHeaderTimeout: 2 * time.Second, ReadTimeout: 4 * time.Second,
		WriteTimeout: 6 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 8192, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12}}
	log.Fatal(server.ListenAndServeTLS(cert, key))
}

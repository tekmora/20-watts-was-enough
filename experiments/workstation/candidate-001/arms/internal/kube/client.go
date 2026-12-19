package kube

import (
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

// APITraffic counts bodies actually read, including partial watch streams.
// It excludes HTTP headers and transport framing.
type APITraffic struct{ Requests, RequestBytes, ResponseBytes uint64 }
type APISnapshot struct{ Get, List, Watch, Create, Update, Other APITraffic }
type apiTraffic struct{ requests, requestBytes, responseBytes atomic.Uint64 }

// APICounters belongs to one client; snapshots may be read concurrently.
type APICounters struct{ classes [6]apiTraffic }

func (c *APICounters) Snapshot() APISnapshot {
	var out [6]APITraffic
	for i := range c.classes {
		m := &c.classes[i]
		out[i] = APITraffic{m.requests.Load(), m.requestBytes.Load(), m.responseBytes.Load()}
	}
	return APISnapshot{out[0], out[1], out[2], out[3], out[4], out[5]}
}

// NewClient loads only the explicit file. No loading rules, environment/home
// discovery, in-cluster fallback or plugin registration is used here (R28).
func NewClient(kubeconfigPath, role string, index int) (kubernetes.Interface, *APICounters, error) {
	config, err := clientConfig(kubeconfigPath, role, index)
	if err != nil {
		return nil, nil, fmt.Errorf("kube client configure: %w", err)
	}
	counters := &APICounters{}
	config.WrapTransport = counters.WrapTransport
	client, err := kubernetes.NewForConfig(config)
	if err != nil {
		return nil, nil, fmt.Errorf("kube client construct: %w", err)
	}
	return client, counters, nil
}

func clientConfig(kubeconfigPath, role string, index int) (*rest.Config, error) {
	if kubeconfigPath == "" || role == "" || index < 0 {
		return nil, fmt.Errorf("kube client: explicit file, role and nonnegative index required")
	}
	raw, err := clientcmd.LoadFromFile(kubeconfigPath)
	if err != nil {
		return nil, fmt.Errorf("kube client load: %w", err)
	}
	if err := clientcmd.ResolveLocalPaths(raw); err != nil {
		return nil, fmt.Errorf("kube client paths: %w", err)
	}
	config, err := clientcmd.NewNonInteractiveClientConfig(*raw, raw.CurrentContext, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
	if err != nil {
		return nil, fmt.Errorf("kube client config: %w", err)
	}
	config.QPS, config.Burst = 5000, 10000
	config.UserAgent = fmt.Sprintf("c001-%s-%d", role, index)
	return config, nil
}

// WrapTransport instruments one HTTP attempt; retries are counted separately.
func (c *APICounters) WrapTransport(next http.RoundTripper) http.RoundTripper {
	return &countTransport{next: next, counters: c}
}

type countTransport struct {
	next     http.RoundTripper
	counters *APICounters
}

func (t *countTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	m := &t.counters.classes[verbClass(req)]
	m.requests.Add(1)
	outbound := req.Clone(req.Context())
	if req.Body != nil {
		outbound.Body = &countBody{ReadCloser: req.Body, count: &m.requestBytes}
	}
	response, err := t.next.RoundTrip(outbound)
	if err != nil {
		// R30(b): client-go compares this error by identity (IsProbableEOF); do not wrap.
		return response, err
	}
	if response.Body != nil {
		response.Body = &countBody{ReadCloser: response.Body, count: &m.responseBytes}
	}
	return response, nil
}

type countBody struct {
	io.ReadCloser
	count *atomic.Uint64
}

func (b *countBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.count.Add(byteCount(n))
	// R30(b): client-go compares this error by identity (IsProbableEOF); do not wrap.
	return n, err
}

// byteCount converts an io byte or queue count to uint64; a negative count, which the io contracts exclude, counts 0.
func byteCount(n int) uint64 {
	if n < 0 {
		return 0
	}
	return uint64(n)
}

func (b *countBody) Close() error {
	// R30(b): client-go compares this error by identity (IsProbableEOF); do not wrap.
	return b.ReadCloser.Close()
}

func verbClass(req *http.Request) int {
	switch req.Method {
	case http.MethodGet:
		return getVerbClass(req)
	case http.MethodPost:
		return 3
	case http.MethodPut, http.MethodPatch:
		return 4
	default:
		return 5
	}
}

func getVerbClass(req *http.Request) int {
	query := req.URL.Query()
	if query.Get("watch") == "true" || query.Get("watch") == "1" {
		return 2
	}
	// Kubernetes resource paths: /api/v1/{resource} or
	// /apis/{group}/{version}/{resource}, optionally /namespaces/{ns}/.
	parts := strings.Split(strings.Trim(req.URL.Path, "/"), "/")
	base := 2
	if len(parts) > 0 && parts[0] == "apis" {
		base = 3
	}
	if len(parts) > base+1 && parts[base] == "namespaces" {
		base += 2
	}
	if len(parts) == base+1 {
		return 1
	}
	return 0
}

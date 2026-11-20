package kube

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func bodyTransport(t *testing.T) (http.RoundTripper, string) {
	t.Helper()
	return roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Body != nil {
			if _, err := io.Copy(io.Discard, r.Body); err != nil {
				return nil, fmt.Errorf("fixture body: %w", err)
			}
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("response")), Header: make(http.Header)}, nil
	}), "http://127.0.0.1"
}

func TestAPICounters(t *testing.T) {
	next, url := bodyTransport(t)
	counts := &APICounters{}
	transport := counts.WrapTransport(next)
	cases := []struct {
		method, path string
		class        int
	}{
		{"GET", "/api/v1/nodes/n", 0}, {"GET", "/api/v1/nodes", 1},
		{"GET", "/api/v1/pods?watch=true", 2}, {"POST", "/api/v1/pods", 3},
		{"PUT", "/api/v1/nodes/n", 4}, {"DELETE", "/api/v1/nodes/n", 5},
		{"GET", "/apis/coordination.k8s.io/v1/namespaces/kube-system/leases", 1},
		{"GET", "/apis/coordination.k8s.io/v1/namespaces/kube-system/leases/a", 0},
		{"GET", "/api/v1/namespaces/default/pods?watch=1", 2},
		{"PATCH", "/api/v1/nodes/n", 4},
	}
	var want [6]APITraffic
	for _, tc := range cases {
		request, err := http.NewRequestWithContext(t.Context(), tc.method, url+tc.path, strings.NewReader("req"))
		if err != nil {
			t.Fatal(err)
		}
		response, err := transport.RoundTrip(request)
		if err != nil {
			t.Fatal(err)
		}
		prefix := make([]byte, 3)
		if _, err := io.ReadFull(response.Body, prefix); err != nil {
			t.Fatal(err)
		}
		partial := counts.Snapshot()
		if _, err := io.Copy(io.Discard, response.Body); err != nil {
			t.Fatal(err)
		}
		if err := response.Body.Close(); err != nil {
			t.Fatal(err)
		}
		if string(prefix) != "res" || partial == counts.Snapshot() {
			t.Fatal("body reads not metered incrementally")
		}
		want[tc.class].Requests++
		want[tc.class].RequestBytes += 3
		want[tc.class].ResponseBytes += 8
	}
	got := counts.Snapshot()
	expected := APISnapshot{want[0], want[1], want[2], want[3], want[4], want[5]}
	if got != expected {
		t.Fatalf("got=%+v want=%+v", got, expected)
	}
}
func TestAPICountersErrors(t *testing.T) {
	c := &APICounters{}
	req, err := http.NewRequestWithContext(t.Context(), "GET", "http://127.0.0.1/api/v1/pods/p", nil)
	if err != nil {
		t.Fatal(err)
	}
	transport := c.WrapTransport(roundTripFunc(func(*http.Request) (*http.Response, error) { return nil, io.EOF }))
	if _, err := transport.RoundTrip(req); err == nil {
		t.Fatal("lost transport error")
	}
	if got := c.Snapshot().Get; got.Requests != 1 || got.ResponseBytes != 0 {
		t.Fatalf("counter=%+v", got)
	}
}
func clientFixture(t *testing.T) string {
	t.Helper()
	fixture := `apiVersion: v1
kind: Config
clusters:
- name: fixture
  cluster:
    server: http://127.0.0.1:1
contexts:
- name: fixture
  context:
    cluster: fixture
current-context: fixture
`
	path := filepath.Join(t.TempDir(), "fixture.yaml")
	if err := os.WriteFile(path, []byte(fixture), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}
func TestNewClient(t *testing.T) {
	path := clientFixture(t)
	client, counts, err := NewClient(path, "replica", 2)
	if err != nil || client == nil || counts == nil {
		t.Fatalf("construct=%v", err)
	}
	assertClientLimits(t, path)
	if counts.Snapshot() != (APISnapshot{}) {
		t.Fatal("construction made HTTP request")
	}
}
func assertClientLimits(t *testing.T, path string) {
	t.Helper()
	config, err := clientConfig(path, "replica", 2)
	if err != nil {
		t.Fatal(err)
	}
	if config.QPS != 5000 || config.Burst != 10000 || config.UserAgent != "c001-replica-2" {
		t.Fatalf("client limits: qps=%v burst=%d ua=%s", config.QPS, config.Burst, config.UserAgent)
	}
}
func TestNewClientInvalid(t *testing.T) {
	path := clientFixture(t)
	cases := []struct {
		path, role string
		index      int
	}{{"", "replica", 0}, {path, "", 0}, {path, "replica", -1}, {path + ".missing", "agent", 0}}
	for _, tc := range cases {
		if _, _, err := NewClient(tc.path, tc.role, tc.index); err == nil {
			t.Fatal("invalid client input accepted")
		}
	}
	if err := os.WriteFile(path, []byte("not: [valid"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := NewClient(path, "agent", 0); err == nil {
		t.Fatal("malformed file accepted")
	}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := NewClient(path, "agent", 0); err == nil {
		t.Fatal("empty file accepted")
	}
}

func TestAPICountersConcurrent(t *testing.T) {
	c := &APICounters{}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 1000 {
			c.classes[0].requests.Add(1)
		}
	}()
	for range 1000 {
		if c.Snapshot().Get.Requests > 1000 {
			t.Fatal("invalid snapshot")
		}
	}
	<-done
	if c.Snapshot().Get.Requests != 1000 {
		t.Fatal("lost increments")
	}
}

func TestTransportErrorIdentity(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"unexpected_eof", io.ErrUnexpectedEOF}, {"eof", io.EOF},
		{"network", &net.OpError{Op: "read", Net: "tcp", Err: io.ErrUnexpectedEOF}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			counts := &APICounters{}
			transport := counts.WrapTransport(roundTripFunc(func(*http.Request) (*http.Response, error) { return nil, tc.err }))
			req, err := http.NewRequestWithContext(t.Context(), "GET", "http://127.0.0.1/api/v1/pods/p", nil)
			if err != nil {
				t.Fatal(err)
			}
			response, got := transport.RoundTrip(req)
			if got != tc.err || !errors.Is(got, tc.err) || response != nil {
				t.Fatalf("error identity: got=%v want=%v response=%v", got, tc.err, response)
			}
			if counts.Snapshot().Get.Requests != 1 {
				t.Fatal("attempt not counted")
			}
		})
	}
}

type errorBody struct{ err error }

func (b errorBody) Read(p []byte) (int, error) { return copy(p, "abc"), b.err }
func (b errorBody) Close() error               { return b.err }

func TestBodyErrorIdentity(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
	}{{"unexpected_eof", io.ErrUnexpectedEOF}, {"eof", io.EOF}, {"nil", nil}} {
		t.Run(tc.name, func(t *testing.T) {
			count := &atomic.Uint64{}
			body := &countBody{ReadCloser: errorBody{tc.err}, count: count}
			buffer := make([]byte, 8)
			n, err := body.Read(buffer)
			if err != tc.err || !errors.Is(err, tc.err) || n != 3 || count.Load() != 3 || string(buffer[:n]) != "abc" {
				t.Fatalf("read=%d err=%v count=%d body=%q", n, err, count.Load(), buffer[:n])
			}
			if err := body.Close(); err != tc.err || !errors.Is(err, tc.err) {
				t.Fatalf("close identity: got=%v want=%v", err, tc.err)
			}
		})
	}
}

package scarcity

import (
	"fmt"
	"testing"
	"time"
)

var epoch = time.Unix(0, 0)

func TestCodeRoundTrip(t *testing.T) {
	for value := range 256 {
		t.Run(fmt.Sprintf("byte_%d", value), func(t *testing.T) {
			code, err := Decode(byte(value))
			if value >= 64 {
				if err == nil {
					t.Fatal("accepted reserved high bits")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			encoded, err := code.Encode()
			if err != nil || encoded != byte(value) {
				t.Fatalf("round trip %02x %v", encoded, err)
			}
			want := Code{CPU: uint8(value >> 4), Mem: uint8(value >> 2 & 3), Slots: uint8(value & 3)}
			if code != want {
				t.Fatalf("layout %v want %v", code, want)
			}
		})
	}
}

func TestEncodeInvalid(t *testing.T) {
	for _, tc := range []struct {
		name string
		code Code
	}{
		{name: "cpu", code: Code{CPU: 4}},
		{name: "mem", code: Code{Mem: 4}},
		{name: "slots", code: Code{Slots: 255}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := tc.code.Encode(); err == nil {
				t.Fatal("invalid code accepted")
			}
		})
	}
}

func TestLimiter(t *testing.T) {
	l, err := NewLimiter(MessageBits, RateBits)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		at   time.Duration
		want bool
	}{
		{name: "first", want: true},
		{name: "same"},
		{name: "partial", at: 500 * time.Millisecond},
		{name: "before_tick", at: time.Second - time.Nanosecond},
		{name: "tick", at: time.Second, want: true},
		{name: "backward", at: 500 * time.Millisecond},
		{name: "capped", at: time.Hour, want: true},
		{name: "no_burst_two", at: time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := l.Allow(epoch.Add(tc.at)); got != tc.want {
				t.Fatalf("allow %v want %v", got, tc.want)
			}
		})
	}
	var zero Limiter
	if zero.Allow(epoch) {
		t.Fatal("unconfigured bucket allowed send")
	}
}

func TestLimiterValidation(t *testing.T) {
	for _, tc := range []struct {
		name           string
		capacity, rate int64
	}{
		{name: "empty"}, {name: "negative", capacity: -24, rate: 24},
		{name: "burst_two", capacity: 48, rate: 24},
		{name: "wrong_rate", capacity: 24, rate: 25},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewLimiter(tc.capacity, tc.rate); err == nil {
				t.Fatal("invalid limiter accepted")
			}
		})
	}
}

func TestReceiverExpiry(t *testing.T) {
	for _, tc := range []struct {
		name string
		age  time.Duration
		live bool
	}{
		{name: "fresh", live: true},
		{name: "exact", age: Lifetime, live: true},
		{name: "expired", age: Lifetime + time.Nanosecond},
		{name: "before_receipt", age: -time.Nanosecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var r Receiver
			v := Versioned{Code: Code{CPU: 3, Mem: 2, Slots: 1}, Version: 1}
			if r.Current(epoch) != (Code{}) || !r.Accept(v, epoch) {
				t.Fatal("initial receiver state")
			}
			want := Code{}
			if tc.live {
				want = v.Code
			}
			if got := r.Current(epoch.Add(tc.age)); got != want {
				t.Fatalf("context %v want %v", got, want)
			}
		})
	}
}

func TestReceiverOrdering(t *testing.T) {
	var r Receiver
	first := Versioned{Code: Code{CPU: 2}, Version: 2}
	if !r.Accept(first, epoch) {
		t.Fatal("first rejected")
	}
	for _, v := range []Versioned{
		{Code: Code{CPU: 3}, Version: 2}, {Version: 1}, {Version: 0},
		{Code: Code{CPU: 4}, Version: 3},
	} {
		if r.Accept(v, epoch.Add(2*time.Second)) {
			t.Fatal("equal/old/invalid accepted")
		}
	}
	if r.Current(epoch.Add(Lifetime+time.Nanosecond)) != (Code{}) {
		t.Fatal("ignored message refreshed expiry")
	}
	if r.Accept(first, epoch.Add(4*time.Second)) {
		t.Fatal("expired high-water mark forgotten")
	}
	if r.Accept(Versioned{Version: 3}, epoch.Add(-time.Second)) {
		t.Fatal("backward receipt accepted")
	}
	if !r.Accept(Versioned{Code: Code{Mem: 1}, Version: 65535}, epoch.Add(4*time.Second)) {
		t.Fatal("larger version rejected")
	}
	if r.Accept(Versioned{Version: 0}, epoch.Add(5*time.Second)) {
		t.Fatal("version wrap accepted")
	}
}

package wire

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

func messages() []any {
	at := time.Unix(100, 0).UTC()
	reservation := agent.Reservation{ID: "r", PodUID: "p", Owner: 2, Node: 4, Req: res.Resources{CPUm: 1, MemMi: 1, Slots: 1}, Deadline: at.Add(time.Second)}
	offer := agent.Offer{ID: "o", Reservation: reservation, Expires: at}
	return []any{
		Admit{Reservation: reservation, Now: at}, Enqueue{Reservation: reservation, Now: at},
		Release{ID: "r", Reason: "test", Now: at}, Accept{OfferID: "o", Now: at}, Cancel{ID: "r", Now: at},
		AdmitResult{Accepted: true}, Offer{Offer: offer}, AcceptResult{OfferID: "o", Accepted: false, Error: "capacity"},
		ReplicaReport{Sender: 1, Epoch: 2, Seq: 3, SentAt: at, Pending: []uint16{0, 65535}},
		AgentReport{Sender: 1, Epoch: 2, Seq: 3, SentAt: at, Free: []res.Resources{{CPUm: 1, MemMi: 2, Slots: 3}}},
		VersionedCode{Code: 63, VersionHi: 255, VersionLo: 255},
	}
}
func TestMessages(t *testing.T) {
	for _, msg := range messages() {
		env, err := Encode("request", msg)
		if err != nil {
			t.Fatal(err)
		}
		t.Run(env.Type, func(t *testing.T) {
			decoded, err := Decode(env)
			if err != nil {
				t.Fatal(err)
			}
			again, err := Encode(env.ID, decoded)
			if err != nil {
				t.Fatal(err)
			}
			if again.Type != env.Type || !bytes.Equal(again.Body, env.Body) {
				t.Fatalf("roundtrip=%+v want=%+v", again, env)
			}
		})
	}
}
func TestMessagesInvalid(t *testing.T) {
	for _, msg := range []any{nil, "unknown", &Admit{}} {
		if _, err := Encode("r", msg); err == nil {
			t.Fatal("unknown message")
		}
	}
	if _, err := Encode("", Cancel{}); err == nil {
		t.Fatal("empty id")
	}
	for _, env := range []Envelope{
		{Type: "unknown", ID: "r", Body: json.RawMessage(`{}`)},
		{Type: "cancel", ID: "", Body: json.RawMessage(`{}`)},
		{Type: "cancel", ID: "r", Body: json.RawMessage(`null`)},
		{Type: "cancel", ID: "r", Body: json.RawMessage(`{"extra":1}`)},
		{Type: "cancel", ID: "r", Body: json.RawMessage(`{} {}`)},
		{Type: "versioned_code", ID: "r", Body: json.RawMessage(`{"code":256}`)},
		{Type: "versioned_code", ID: "r", Body: json.RawMessage(`{"code":64}`)},
	} {
		if _, err := Decode(env); err == nil {
			t.Fatalf("invalid envelope=%+v", env)
		}
	}
}
func TestVersionedCode(t *testing.T) {
	for _, version := range []uint16{0, 1, 256, 65535} {
		original := scarcity.Versioned{Code: scarcity.Code{CPU: 3, Mem: 2, Slots: 1}, Version: version}
		wire, err := EncodeVersioned(original)
		if err != nil {
			t.Fatal(err)
		}
		got, err := wire.Versioned()
		if err != nil || got != original {
			t.Fatalf("got=%+v err=%v", got, err)
		}
		raw, err := json.Marshal(wire)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Contains(raw, []byte(`"code":57`)) {
			t.Fatalf("not integer code: %s", raw)
		}
	}
	if _, err := EncodeVersioned(scarcity.Versioned{Code: scarcity.Code{CPU: 4}}); err == nil {
		t.Fatal("invalid code")
	}
	if _, err := (VersionedCode{Code: 64}).Versioned(); err == nil {
		t.Fatal("reserved bits")
	}
}

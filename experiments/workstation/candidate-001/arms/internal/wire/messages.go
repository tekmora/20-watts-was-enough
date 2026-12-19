package wire

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/aggregator"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

type Envelope struct {
	Type string          `json:"t"`
	ID   string          `json:"id"`
	Body json.RawMessage `json:"b"`
}

// Enqueue is the A1/A3/A3f/A4 queued admission; Admit is synchronous A2.
type Admit struct {
	Reservation agent.Reservation
	Now         time.Time
}
type Enqueue struct {
	Reservation agent.Reservation
	Now         time.Time
}
type Release struct {
	ID, Reason string
	Now        time.Time
}
type Accept struct {
	OfferID string
	Now     time.Time
}
type Cancel struct {
	ID  string
	Now time.Time
}

// AdmitResult also acknowledges Enqueue; Accepted means Enqueue returned nil.
type AdmitResult struct {
	Accepted bool
	Error    string
}
type Offer struct{ Offer agent.Offer }
type AcceptResult struct {
	OfferID  string
	Accepted bool
	Error    string
}
type ReplicaReport aggregator.ReplicaReport
type AgentReport aggregator.AgentReport

// VersionedCode uses JSON integers, never []byte's base64 representation.
type VersionedCode struct {
	Code      uint8 `json:"code"`
	VersionHi uint8 `json:"version_hi"`
	VersionLo uint8 `json:"version_lo"`
}

func EncodeVersioned(v scarcity.Versioned) (VersionedCode, error) {
	code, err := v.Code.Encode()
	if err != nil {
		return VersionedCode{}, fmt.Errorf("wire versioned encode: %w", err)
	}
	return VersionedCode{Code: code, VersionHi: uint8(v.Version >> 8), VersionLo: uint8(v.Version & 0xff)}, nil //#nosec G115 -- Version is uint16: v.Version >> 8 <= 0xff and the low byte is masked
}
func (v VersionedCode) Versioned() (scarcity.Versioned, error) {
	code, err := scarcity.Decode(v.Code)
	if err != nil {
		return scarcity.Versioned{}, fmt.Errorf("wire versioned decode: %w", err)
	}
	return scarcity.Versioned{Code: code, Version: uint16(v.VersionHi)<<8 | uint16(v.VersionLo)}, nil
}

// Encode accepts only the finite R24 message vocabulary, with no reflection.
func Encode(id string, msg any) (Envelope, error) {
	kind, err := messageType(msg)
	if err != nil {
		return Envelope{}, fmt.Errorf("wire encode: %w", err)
	}
	if id == "" {
		return Envelope{}, fmt.Errorf("wire encode: request id required")
	}
	body, err := json.Marshal(msg)
	if err != nil {
		return Envelope{}, fmt.Errorf("wire encode body: %w", err)
	}
	e := Envelope{Type: kind, ID: id, Body: body}
	if _, err := Decode(e); err != nil {
		return Envelope{}, fmt.Errorf("wire encode validate: %w", err)
	}
	return e, nil
}
func messageType(msg any) (string, error) {
	switch msg.(type) {
	case Admit:
		return "admit", nil
	case Enqueue:
		return "enqueue", nil
	case Release:
		return "release", nil
	case Accept:
		return "accept", nil
	case Cancel:
		return "cancel", nil
	case AdmitResult:
		return "admit_result", nil
	case Offer:
		return "offer", nil
	case AcceptResult:
		return "accept_result", nil
	default:
		return reportType(msg)
	}
}
func reportType(msg any) (string, error) {
	switch msg.(type) {
	case ReplicaReport:
		return "replica_report", nil
	case AgentReport:
		return "agent_report", nil
	case VersionedCode:
		return "versioned_code", nil
	default:
		return "", fmt.Errorf("unsupported message %T", msg)
	}
}

// Decode returns one of the concrete message structs above. Domain admission
// remains in the existing core; this boundary validates JSON shape and type.
func Decode(e Envelope) (any, error) {
	if err := validEnvelope(e); err != nil {
		return nil, fmt.Errorf("wire decode envelope: %w", err)
	}
	switch e.Type {
	case "admit":
		return decodeBody[Admit](e.Body)
	case "enqueue":
		return decodeBody[Enqueue](e.Body)
	case "release":
		return decodeBody[Release](e.Body)
	case "accept":
		return decodeBody[Accept](e.Body)
	case "cancel":
		return decodeBody[Cancel](e.Body)
	case "admit_result":
		return decodeBody[AdmitResult](e.Body)
	case "offer":
		return decodeBody[Offer](e.Body)
	case "accept_result":
		return decodeBody[AcceptResult](e.Body)
	default:
		return decodeReport(e)
	}
}
func decodeReport(e Envelope) (any, error) {
	switch e.Type {
	case "replica_report":
		return decodeBody[ReplicaReport](e.Body)
	case "agent_report":
		return decodeBody[AgentReport](e.Body)
	case "versioned_code":
		v, err := decodeBody[VersionedCode](e.Body)
		if err != nil {
			return nil, err
		}
		if _, err := v.Versioned(); err != nil {
			return nil, fmt.Errorf("wire decode code: %w", err)
		}
		return v, nil
	default:
		return nil, fmt.Errorf("wire decode: unknown message %q", e.Type)
	}
}
func decodeBody[T any](body []byte) (T, error) {
	var value T
	if err := strictJSON(body, &value); err != nil {
		return value, fmt.Errorf("wire decode body: %w", err)
	}
	return value, nil
}
func strictJSON(body []byte, value any) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return fmt.Errorf("json decode: %w", err)
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		if err != nil {
			return fmt.Errorf("json trailing data: %w", err)
		}
		return fmt.Errorf("json trailing value")
	}
	return nil
}

func validEnvelope(e Envelope) error {
	if e.ID == "" || len(e.Body) == 0 || bytes.Equal(bytes.TrimSpace(e.Body), []byte("null")) {
		return fmt.Errorf("request id and non-null body required")
	}
	return nil
}

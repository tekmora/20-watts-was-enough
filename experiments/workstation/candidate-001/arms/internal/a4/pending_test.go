package a4

import (
	"reflect"
	"strconv"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

func TestPendingStates(t *testing.T) {
	pods := []PodState{
		{UID: "waiting"}, {UID: "R4_backoff", Class: 1}, {UID: "R14_abstained", Class: 1},
		{UID: "bound", Bound: true}, {UID: "dropped", Dropped: true},
		{UID: "finished", Finished: true}, {UID: "R5_parked", ParkedUnresolved: true},
	}
	for _, tc := range []struct {
		name string
		live []int
		want []uint16
	}{
		{name: "owned_including_backoff", live: []int{0}, want: []uint16{1, 2}},
		{name: "foreign_owner", live: []int{1}, want: []uint16{0, 0}},
		{name: "no_owner", want: []uint16{0, 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Pending(0, tc.live, pods, 2)
			if err != nil || !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("pending %v %v want %v", got, err, tc.want)
			}
		})
	}
}

func TestPendingOwnership(t *testing.T) {
	live := []int{0, 1}
	pods := make([]PodState, 100)
	want := [2]uint16{}
	for i := range pods {
		pods[i] = PodState{UID: strconv.Itoa(i)}
		id, ok := owner.Owner(pods[i].UID, live)
		if !ok {
			t.Fatal("fixture owner")
		}
		want[id]++
	}
	for replica := range 2 {
		got, err := Pending(replica, live, pods, 1)
		if err != nil || got[0] != want[replica] || got[0] == 0 {
			t.Fatalf("owned pending %v %v", got, err)
		}
	}
}

func TestPendingSaturation(t *testing.T) {
	for _, count := range []int{65534, 65535, 65536} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			pods := make([]PodState, count+1)
			for i := range count {
				pods[i] = PodState{UID: strconv.Itoa(i)}
			}
			pods[count] = PodState{UID: "other_class", Class: 1}
			got, err := Pending(0, []int{0}, pods, 2)
			if err != nil || got[0] != uint16(min(count, 65535)) || got[1] != 1 {
				t.Fatalf("saturation %v %v", got, err)
			}
		})
	}
}

func TestPendingValidation(t *testing.T) {
	for _, tc := range []struct {
		name             string
		replica, classes int
		live             []int
		pods             []PodState
	}{
		{name: "negative_replica", replica: -1, classes: 1},
		{name: "no_classes"}, {name: "class_bound", classes: sample.MaxNodes + 1},
		{name: "duplicate_live", classes: 1, live: []int{0, 0}},
		{name: "unsorted_live", classes: 1, live: []int{1, 0}},
		{name: "negative_live", classes: 1, live: []int{-1}},
		{name: "missing_uid", classes: 1, pods: []PodState{{}}},
		{name: "bad_class", classes: 1, pods: []PodState{{UID: "u", Class: 1}}},
		{name: "duplicate_uid", classes: 1, pods: []PodState{{UID: "u"}, {UID: "u"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Pending(tc.replica, tc.live, tc.pods, tc.classes); err == nil {
				t.Fatal("invalid pending state accepted")
			}
		})
	}
}

package main

import "testing"

func TestDesiredFollowsAssignedJobs(t *testing.T) {
	if got := desired(0, 4, 2); got != 2 {
		t.Fatalf("assigned jobs: got %d", got)
	}
	if got := desired(1, 4, 2); got != 3 {
		t.Fatalf("min ahead of assigned: got %d", got)
	}
	if got := desired(0, 1, 5); got != 1 {
		t.Fatalf("capacity caps the count: got %d", got)
	}
	if got := desired(0, 0, 3); got != 0 {
		t.Fatalf("no capacity: got %d", got)
	}
}

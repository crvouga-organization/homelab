package main

// desired is how many runners the scale set should have online.
// actions/scaleset documents the count as statistics.TotalAssignedJobs.
// The dockerscaleset example keeps min runners ahead of that count and
// never above the capacity the host reports.
func desired(minRunners, maxRunners, assigned int) int {
	if maxRunners < 0 {
		maxRunners = 0
	}
	if minRunners < 0 {
		minRunners = 0
	}
	if assigned < 0 {
		assigned = 0
	}
	target := minRunners + assigned
	if target > maxRunners {
		return maxRunners
	}
	return target
}

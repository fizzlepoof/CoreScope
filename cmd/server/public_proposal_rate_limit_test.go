package main

import (
	"fmt"
	"math"
	"net/http"
	"strings"
	"testing"
)

// PRO-1427 finding 10: anonymous admission control must run BEFORE expensive
// geometry parsing/validation, keyed on minimal short-lived data only.
// Pending capacity and caller-supplied idempotency keys are not temporal rate
// limits: a visitor (or script) that rotates submissionKey and names can hammer
// the full canonical Polygon validation without ever storing a row. These
// tests pin the specified limits through the registered public handler with
// real store readback; no visitor IP or fingerprint may persist in permanent
// proposal history.

func heavyMultiPolygon(memberCount, positionsPerRing int) string {
	members := make([]string, 0, memberCount)
	for m := 0; m < memberCount; m++ {
		// Each member is a distinct small square translated east/south so no
		// two members of one submission overlap or touch (canonical rule).
		offset := float64(m) * 2.0
		pts := make([]string, 0, positionsPerRing+1)
		for i := 0; i < positionsPerRing; i++ {
			angle := float64(i) * 2.0 * 3.141592653589793 / float64(positionsPerRing)
			radius := 0.25 + 0.15*math.Cos(13.0*angle)
			lon := offset + 0.5 + radius*math.Cos(angle)
			lat := -offset - 0.5 + radius*math.Sin(angle)
			pts = append(pts, fmt.Sprintf("[%.6f,%.6f]", lon, lat))
		}
		pts = append(pts, pts[0])
		ring := "[" + strings.Join(pts, ",") + "]"
		members = append(members, "["+ring+"]")
	}
	return "{\"type\":\"MultiPolygon\",\"coordinates\":[" + strings.Join(members, ",") + "]}"
}

func proposalPayload(name, geometry, key string) string {
	return `{"name":"` + name + `","geometry":` + geometry +
		`,"submissionKey":"` + key + `"}`
}

func TestPublicProposalRateLimitThrottlesDistinctAnonymousCandidates(t *testing.T) {
	srv := newTestAdminServer(t)
	heavy := heavyMultiPolygon(10, 800)

	var lastCode int
	var lastBody string
	for i := 0; i < 25; i++ {
		name := fmt.Sprintf("throttle %02d", i)
		key := fmt.Sprintf("throttle-key-%02d", i)
		w := submitPublicProposal(t, srv, proposalPayload(name, heavy, key))
		lastCode, lastBody = w.Code, w.Body.String()
		if lastCode == http.StatusTooManyRequests {
			pending, countErr := srv.admin.CountPendingHashRegionProposals()
			if countErr != nil || pending != int64(i) {
				t.Fatalf("throttled at %d with %d stored rows (err %v): rate limit must reject BEFORE storing", i, pending, countErr)
			}
			return
		}
		if lastCode != http.StatusOK {
			t.Fatalf("submission %d: want 200 or 429, got %d: %s", i, lastCode, lastBody)
		}
	}
	t.Fatalf("distinct-key anonymous burst never throttled within 25 heavy submissions; last response %d: %s", lastCode, lastBody)
}

func TestPublicProposalRateLimitDoesNotPersistVisitorIdentity(t *testing.T) {
	srv := newTestAdminServer(t)
	secret := "987654321-secret-visitor"
	w := submitPublicProposal(t, srv, proposalPayload("privacy bay", barePolygonA(), secret))
	if w.Code != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", w.Code, w.Body.String())
	}
	queue, queueErr := srv.admin.ListPendingHashRegionProposals(10, 0)
	if queueErr != nil || len(queue) != 1 {
		t.Fatalf("pending queue after submission: %v", queueErr)
	}
	events, eventsErr := srv.admin.ListHashRegionProposalEvents(queue[0].ProposalID, 50, 0)
	if eventsErr != nil || len(events) == 0 {
		t.Fatalf("events for submitted thread: %v", eventsErr)
	}
	for _, event := range events {
		if strings.Contains(event.Note, secret) || strings.Contains(event.ActorLabel, secret) {
			t.Errorf("submitted-event note/actor must not persist the caller submission key: %q / %q", event.Note, event.ActorLabel)
		}
	}
}

func TestPublicProposalRateLimitKeepsEnforcingAtPendingCapacity(t *testing.T) {
	srv := newTestAdminServer(t)
	const pendingCap = 200
	for i := 0; i < pendingCap; i++ {
		name := fmt.Sprintf("cap %03d", i)
		key := fmt.Sprintf("cap-key-%03d", i)
		w := submitPublicProposal(t, srv, proposalPayload(name, barePolygonA(), key))
		if w.Code != http.StatusOK {
			t.Fatalf("fill submission %d: want 200, got %d: %s", i, w.Code, w.Body.String())
		}
	}
	pending, countErr := srv.admin.CountPendingHashRegionProposals()
	if countErr != nil || pending != pendingCap {
		t.Fatalf("queue must sit at exactly the cap, got %d (err %v)", pending, countErr)
	}
	// A fresh candidate identity beyond capacity must still be refused —
	// capacity protection keeps working when admission would otherwise pass.
	w := submitPublicProposal(t, srv, proposalPayload("beyond cap", barePolygonA(), "cap-key-fresh"))
	if w.Code != http.StatusTooManyRequests {
		t.Errorf("at-capacity submission with a fresh key: want 429, got %d: %s", w.Code, w.Body.String())
	}
	pendingAfter, afterErr := srv.admin.CountPendingHashRegionProposals()
	if afterErr != nil || pendingAfter != pendingCap {
		t.Errorf("refused at-capacity submissions must not grow the queue: %d (err %v)", pendingAfter, afterErr)
	}
}

func TestPublicProposalRateLimitExpiresAndAllowsMore(t *testing.T) {
	srv := newTestAdminServer(t)
	w := submitPublicProposal(t, srv, proposalPayload("expiry bay", barePolygonA(), "expiry-key"))
	if w.Code != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", w.Code, w.Body.String())
	}
	srv.resetPublicProposalAdmission()
	w2 := submitPublicProposal(t, srv, proposalPayload("second bay", barePolygonA(), "second-key"))
	if w2.Code != http.StatusOK {
		t.Fatalf("after admission-window expiry want 200, got %d: %s", w2.Code, w2.Body.String())
	}
}

func TestPublicProposalRateLimitDoesNotThrottleRejectedNameResubmission(t *testing.T) {
	srv := newTestAdminServer(t)
	first := submitPublicProposal(t, srv, proposalPayload("recycled bay", barePolygonA(), "recycle-key-1"))
	if first.Code != http.StatusOK {
		t.Fatalf("first submission: want 200, got %d: %s", first.Code, first.Body.String())
	}
	queue, queueErr := srv.admin.ListPendingHashRegionProposals(10, 0)
	if queueErr != nil || len(queue) != 1 {
		t.Fatalf("pending queue after first submission: %v", queueErr)
	}
	other := submitPublicProposal(t, srv, proposalPayload("other bay", barePolygonA(), "recycle-key-2"))
	if other.Code != http.StatusOK {
		t.Fatalf("second submission: want 200, got %d: %s", other.Code, other.Body.String())
	}
	if _, rejectErr := srv.admin.RejectHashRegionProposal(
		queue[0].ProposalID, queue[0].Revision, "parked", 1, "admin"); rejectErr != nil {
		t.Fatalf("reject first thread: %v", rejectErr)
	}
	// Product rule 1: a rejected name may be proposed again. A short-lived
	// admission window must never lock that legitimate resubmission out.
	resubmit := submitPublicProposal(t, srv, proposalPayload("recycled bay", barePolygonA(), "recycle-key-3"))
	if resubmit.Code != http.StatusOK {
		t.Errorf("resubmitting a rejected name within the admission window: want 200, got %d: %s",
			resubmit.Code, resubmit.Body.String())
	}
	pending, countErr := srv.admin.CountPendingHashRegionProposals()
	if countErr != nil || pending != 2 {
		t.Errorf("want 2 pending threads after resubmission, got %d (err %v)", pending, countErr)
	}
}

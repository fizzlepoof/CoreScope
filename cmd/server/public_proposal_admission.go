package main

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// PRO-1427 finding 10: bounded, minimal, short-lived anonymous admission for
// public proposal submissions. Pending capacity and caller-supplied
// idempotency keys are NOT temporal rate limits: a script that rotates
// submissionKey and names can force the full canonical Polygon/MultiPolygon
// validation on every request without ever storing a row. This limiter runs
// BEFORE expensive geometry parsing/validation and keeps only short-lived
// in-memory state — no visitor IP, fingerprint or any other identity is ever
// persisted into permanent proposal history.
//
// The key is a coarse network class (/20 for IPv4, /27 for IPv6) plus a
// coarse User-Agent bucket, so ordinary shared-NAT visitors are not blocked
// as one visitor while per-address hammering still costs the hammerer. The
// table is capped and oldest-first evicted; saturation never evicts an
// unexpired source to hand its slot back (that would let a busy visitor reset
// its own budget) — it simply refuses admission instead.

const (
	publicProposalAdmissionWindow    = 5 * time.Minute
	publicProposalAdmissionMaxSource = 6
	publicProposalAdmissionMaxTable  = 1024
)

type publicProposalAdmissionTable struct {
	mu      sync.Mutex
	entries map[string]publicProposalAdmissionEntry
}

type publicProposalAdmissionEntry struct {
	count     int
	firstSeen time.Time
}

// resetPublicProposalAdmission clears the short-lived admission window in
// place. It exists so throttle/expiry behavior is testable deterministically
// without wall-clock waits; production request paths never call it, and it
// stores nothing: the entries map simply returns to its zero state.
func (s *Server) resetPublicProposalAdmission() {
	s.publicProposalAdmission.mu.Lock()
	defer s.publicProposalAdmission.mu.Unlock()
	s.publicProposalAdmission.entries = map[string]publicProposalAdmissionEntry{}
}

// publicProposalAdmit reports whether this anonymous submission may proceed
// to expensive validation. It stores nothing beyond the coarse source key, a
// count and a timestamp; all state expires with the window or under
// oldest-first eviction at the table cap.
func (s *Server) publicProposalAdmit(r *http.Request) bool {
	now := time.Now()
	sourceKey := publicProposalSourceKey(r)

	admission := &s.publicProposalAdmission
	admission.mu.Lock()
	defer admission.mu.Unlock()
	if admission.entries == nil {
		admission.entries = map[string]publicProposalAdmissionEntry{}
	}

	entry, live := admission.entries[sourceKey]
	if !live || now.Sub(entry.firstSeen) >= publicProposalAdmissionWindow {
		// New window for this source. At the table cap an expired entry is
		// replaced in place; if every entry is still unexpired the table is
		// saturated and admission stays refused until something expires —
		// an active source can never evict itself back into its own budget.
		if len(admission.entries) >= publicProposalAdmissionMaxTable {
			oldestKey, oldest := oldestPublicProposalAdmission(admission.entries)
			if oldestKey != "" && now.Sub(oldest) >= publicProposalAdmissionWindow {
				delete(admission.entries, oldestKey)
			} else {
				return false
			}
		}
		admission.entries[sourceKey] = publicProposalAdmissionEntry{count: 1, firstSeen: now}
		return true
	}
	if entry.count >= publicProposalAdmissionMaxSource {
		return false
	}
	entry.count++
	admission.entries[sourceKey] = entry
	return true
}

func oldestPublicProposalAdmission(entries map[string]publicProposalAdmissionEntry) (string, time.Time) {
	oldestKey := ""
	var oldest time.Time
	for key, entry := range entries {
		if oldestKey == "" || entry.firstSeen.Before(oldest) {
			oldestKey = key
			oldest = entry.firstSeen
		}
	}
	return oldestKey, oldest
}

// publicProposalSourceKey derives the minimal short-lived source identity: a
// coarse network class from the request peer address plus a User-Agent
// bucket. Unparseable or loopback addresses share one explicit bucket so
// in-process tests (httptest 127.0.0.1) all exercise the same window, while
// real deployments key on public coarse classes only.
func publicProposalSourceKey(r *http.Request) string {
	class := "unknown"
	if host, _, splitErr := net.SplitHostPort(r.RemoteAddr); splitErr == nil {
		if ip := net.ParseIP(host); ip != nil {
			if mask, ok := publicProposalNetworkMask(ip); ok {
				if network := ip.Mask(mask); network != nil {
					class = network.String()
				}
			}
		}
	}
	bucket := "other"
	agent := r.UserAgent()
	switch {
	case strings.Contains(agent, "curl") || strings.Contains(agent, "wget"):
		bucket = "cli"
	case strings.Contains(agent, "Mozilla"):
		bucket = "browser"
	}
	return class + "|" + bucket
}

// publicProposalNetworkMask picks the coarse class mask: /20 for IPv4 and
// /27 for IPv6 (roughly an order of magnitude above a single visitor).
func publicProposalNetworkMask(ip net.IP) (net.IPMask, bool) {
	if v4 := ip.To4(); v4 != nil {
		return net.CIDRMask(20, 32), true
	}
	if ip.To16() != nil {
		return net.CIDRMask(27, 128), true
	}
	return nil, false
}

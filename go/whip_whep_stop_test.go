// Copyright (c) 2025-2026 Steve Seguin
// SPDX-License-Identifier: MPL-2.0

package vdoninja

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type trackingReadCloser struct {
	io.Reader
	closed bool
}

func (t *trackingReadCloser) Close() error {
	t.closed = true
	return nil
}

type fakeCloser struct {
	calls int
	err   error
}

func (f *fakeCloser) Close() error {
	f.calls++
	return f.err
}

func TestWHIPAndWHEPStopSuccessAndIdempotentStatuses(t *testing.T) {
	const (
		resourceURL = "https://edge.example.invalid/session/abc?secret=url-secret-123"
		authToken   = "top-secret-bearer-token"
	)

	cases := []struct {
		name   string
		status int
		whep   bool
	}{
		{name: "WHIP_204", status: http.StatusNoContent, whep: false},
		{name: "WHEP_200", status: http.StatusOK, whep: true},
		{name: "WHIP_404_idempotent", status: http.StatusNotFound, whep: false},
		{name: "WHEP_410_idempotent", status: http.StatusGone, whep: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var (
				reqCount int
				gotReq   *http.Request
				body     = &trackingReadCloser{Reader: strings.NewReader("ignored-body")}
			)
			httpClient := &http.Client{
				Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					reqCount++
					gotReq = r
					return &http.Response{
						StatusCode: tc.status,
						Header:     make(http.Header),
						Body:       body,
					}, nil
				}),
			}
			headers := map[string]string{"X-Custom": "val-1"}

			var err error
			if tc.whep {
				c := NewWHEPClient("https://edge.example.invalid/whep", WHEPOptions{
					AuthToken:  authToken,
					Headers:    headers,
					HTTPClient: httpClient,
				})
				c.resource = resourceURL
				err = c.Stop(context.Background())
			} else {
				c := NewWHIPClient("https://edge.example.invalid/whip", WHIPOptions{
					AuthToken:  authToken,
					Headers:    headers,
					HTTPClient: httpClient,
				})
				c.resource = resourceURL
				err = c.Stop(context.Background())
			}

			if err != nil {
				t.Fatalf("Stop returned unexpected error: %v", err)
			}
			if reqCount != 1 {
				t.Fatalf("expected exactly 1 DELETE request, got %d", reqCount)
			}
			if !body.closed {
				t.Fatal("expected response body to be closed")
			}
			if gotReq.Method != http.MethodDelete {
				t.Fatalf("expected DELETE, got %s", gotReq.Method)
			}
			if gotReq.URL.String() != resourceURL {
				t.Fatalf("expected URL %q, got %q", resourceURL, gotReq.URL.String())
			}
			if got := gotReq.Header.Get("Authorization"); got != "Bearer "+authToken {
				t.Fatalf("unexpected Authorization header: %q", got)
			}
			if got := gotReq.Header.Get("X-Custom"); got != "val-1" {
				t.Fatalf("unexpected X-Custom header: %q", got)
			}
		})
	}
}

func TestWHIPAndWHEPStopNon2xxStatusAndNoSecretLeakage(t *testing.T) {
	const (
		resourceURL = "https://edge.example.invalid/session/abc?secret=url-secret-123"
		authToken   = "top-secret-bearer-token"
		secretBody  = "SENSITIVE_BODY_LEAK_TOKEN=xyz789"
	)

	cases := []struct {
		name   string
		status int
		want   string
		whep   bool
	}{
		{name: "WHIP_503", status: http.StatusServiceUnavailable, want: "vdoninja: delete resource returned HTTP 503", whep: false},
		{name: "WHEP_409", status: http.StatusConflict, want: "vdoninja: delete resource returned HTTP 409", whep: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var (
				reqCount int
				body     = &trackingReadCloser{Reader: strings.NewReader(secretBody)}
			)
			httpClient := &http.Client{
				Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					reqCount++
					return &http.Response{
						StatusCode: tc.status,
						Header:     make(http.Header),
						Body:       body,
					}, nil
				}),
			}

			var err error
			if tc.whep {
				c := NewWHEPClient("https://edge.example.invalid/whep", WHEPOptions{
					AuthToken:  authToken,
					HTTPClient: httpClient,
				})
				c.resource = resourceURL
				err = c.Stop(context.Background())
			} else {
				c := NewWHIPClient("https://edge.example.invalid/whip", WHIPOptions{
					AuthToken:  authToken,
					HTTPClient: httpClient,
				})
				c.resource = resourceURL
				err = c.Stop(context.Background())
			}

			if err == nil {
				t.Fatalf("expected error for HTTP %d, got nil", tc.status)
			}
			if reqCount != 1 {
				t.Fatalf("expected exactly 1 DELETE request (no retries), got %d", reqCount)
			}
			if !body.closed {
				t.Fatal("expected response body to be closed on error status")
			}
			msg := err.Error()
			if msg != tc.want {
				t.Fatalf("expected error %q, got %q", tc.want, msg)
			}
			for _, forbidden := range []string{secretBody, authToken, "url-secret-123"} {
				if strings.Contains(msg, forbidden) {
					t.Fatalf("error message leaked sensitive string %q: %q", forbidden, msg)
				}
			}
		})
	}
}

func TestStopResourceCloserAndErrorSemantics(t *testing.T) {
	const (
		resourceURL = "https://edge.example.invalid/session/abc?secret=url-secret-123"
		authToken   = "top-secret-bearer-token"
	)

	t.Run("no_resource_still_closes_peer", func(t *testing.T) {
		calledHTTP := false
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calledHTTP = true
				return nil, errors.New("should not be called")
			}),
		}
		closer := &fakeCloser{}
		if err := stopResourceWithCloser(context.Background(), httpClient, "", authToken, nil, closer); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if calledHTTP {
			t.Fatal("expected no HTTP request when resource is empty")
		}
		if closer.calls != 1 {
			t.Fatalf("expected closer to be called once, got %d", closer.calls)
		}
	})

	t.Run("invalid_resource_url_surfaces_error_and_closes_peer", func(t *testing.T) {
		closer := &fakeCloser{}
		err := stopResourceWithCloser(context.Background(), &http.Client{}, "://bad-url?secret=url-secret-123", authToken, nil, closer)
		if err == nil {
			t.Fatal("expected error for invalid resource URL")
		}
		if closer.calls != 1 {
			t.Fatalf("expected peer closer to run despite invalid URL, got %d", closer.calls)
		}
		for _, forbidden := range []string{"url-secret-123", authToken} {
			if strings.Contains(err.Error(), forbidden) {
				t.Fatalf("invalid URL error leaked %q: %q", forbidden, err.Error())
			}
		}
	})

	t.Run("transport_error_surfaces_without_url_leak_and_closes_peer", func(t *testing.T) {
		transportErr := errors.New("dial tcp: connection refused")
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return nil, transportErr
			}),
		}
		closer := &fakeCloser{}
		err := stopResourceWithCloser(context.Background(), httpClient, resourceURL, authToken, nil, closer)
		if err == nil {
			t.Fatal("expected transport error")
		}
		if !errors.Is(err, transportErr) {
			t.Fatalf("expected wrapped transport error, got %v", err)
		}
		if closer.calls != 1 {
			t.Fatalf("expected peer closer to run on transport failure, got %d", closer.calls)
		}
		for _, forbidden := range []string{"url-secret-123", authToken} {
			if strings.Contains(err.Error(), forbidden) {
				t.Fatalf("transport error leaked %q: %q", forbidden, err.Error())
			}
		}
	})

	t.Run("peer_close_only_error_returned_when_delete_succeeds", func(t *testing.T) {
		body := &trackingReadCloser{Reader: strings.NewReader("")}
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusNoContent,
					Header:     make(http.Header),
					Body:       body,
				}, nil
			}),
		}
		closeErr := errors.New("peer close boom")
		closer := &fakeCloser{err: closeErr}
		err := stopResourceWithCloser(context.Background(), httpClient, resourceURL, authToken, nil, closer)
		if !errors.Is(err, closeErr) {
			t.Fatalf("expected close error %v, got %v", closeErr, err)
		}
		if !body.closed {
			t.Fatal("expected response body to be closed")
		}
		if closer.calls != 1 {
			t.Fatalf("expected closer called once, got %d", closer.calls)
		}
	})

	t.Run("combined_delete_and_peer_close_error_preserves_delete_error", func(t *testing.T) {
		body := &trackingReadCloser{Reader: strings.NewReader("SENSITIVE_BODY")}
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusServiceUnavailable,
					Header:     make(http.Header),
					Body:       body,
				}, nil
			}),
		}
		closer := &fakeCloser{err: errors.New("secondary close error")}
		err := stopResourceWithCloser(context.Background(), httpClient, resourceURL, authToken, nil, closer)
		if err == nil {
			t.Fatal("expected error when both DELETE and close fail")
		}
		if !body.closed {
			t.Fatal("expected response body to be closed")
		}
		if closer.calls != 1 {
			t.Fatalf("expected closer to still run when DELETE fails, got %d", closer.calls)
		}
		if err.Error() != "vdoninja: delete resource returned HTTP 503" {
			t.Fatalf("expected DELETE error to be preserved, got %q", err.Error())
		}
	})
}

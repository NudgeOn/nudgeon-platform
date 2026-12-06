package channel

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type fcmTestTransport func(*http.Request) (*http.Response, error)

func (f fcmTestTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

// Exercise oauth2's actual JWT exchange, including its wrapping of transport errors.
func TestFCMTokenFailures(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	privateKey := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	account := func(key []byte) []byte {
		b, err := json.Marshal(map[string]string{"type": "service_account", "client_email": "test@example.test", "project_id": "test", "private_key": string(key), "token_uri": "https://issuer.example.test/token"})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	sa := account(privateKey)
	for _, tc := range []struct {
		name   string
		status int
		code   string
		class  FailureClass
		after  time.Duration
	}{
		{"transport", 0, "", FailureRetryable, 0},
		{"invalid grant", 400, "invalid_grant", FailureCredentialAuth, 0},
		{"invalid client", 401, "invalid_client", FailureCredentialAuth, 0},
		{"forbidden", 403, "", FailureCredentialAuth, 0},
		{"unknown bad request", 400, "", FailureRetryable, 4 * time.Second},
		{"temporary OAuth error", 400, "temporarily_unavailable", FailureRetryable, 4 * time.Second},
		{"rate limit", 429, "", FailureRateLimited, 4 * time.Second},
		{"upstream failure", 503, "", FailureRetryable, 4 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recovered := false
			client := newFCMClient(&http.Client{Transport: fcmTestTransport(func(req *http.Request) (*http.Response, error) {
				status, body := 200, `{"name":"projects/test/messages/ok"}`
				switch req.URL.Host {
				case "issuer.example.test":
					if recovered {
						body = `{"access_token":"test-only","token_type":"Bearer","expires_in":3600}`
					} else {
						if tc.status == 0 {
							return nil, errors.New("temporary transport failure")
						}
						status, body = tc.status, `{"error":"`+tc.code+`"}`
					}
				case "fcm.googleapis.com":
					if !recovered || req.Header.Get("Authorization") != "Bearer test-only" {
						t.Fatal("unexpected provider request")
					}
				default:
					t.Fatalf("unexpected host %s", req.URL.Host)
				}
				return &http.Response{StatusCode: status, Header: http.Header{"Retry-After": {"4"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
			})})
			send := func() (string, error) {
				return client.send(context.Background(), sa, "test-device", &PushContent{}, false)
			}
			_, err := send()
			if err == nil || Classify(err) != tc.class || RetryAfterOf(err) != tc.after {
				t.Fatalf("got %v, backoff %v", err, RetryAfterOf(err))
			}
			if tc.class != FailureCredentialAuth {
				recovered = true
				if id, err := send(); err != nil || id != "projects/test/messages/ok" {
					t.Fatalf("retry: %q %v", id, err)
				}
			}
		})
	}
	_, _, err = newFCMClient(nil).tokenSource(context.Background(), account([]byte("invalid")))
	if err == nil || Classify(err) != FailureCredentialAuth {
		t.Fatalf("invalid key: %v", err)
	}
}

func TestFCMTokenEndpointOutageIsRetryable(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
		want   FailureClass
	}{
		{503, `{"error":"backend_error"}`, FailureRetryable},
		{400, `{"error":"invalid_grant","error_description":"Invalid grant"}`, FailureCredentialAuth},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		}))
		sa := testServiceAccount(t, srv.URL)
		f := newFCMClient(srv.Client())
		_, err := f.send(context.Background(), sa, "tok", &PushContent{Title: "t", Body: "b"}, false)
		srv.Close()
		if got := Classify(err); got != tc.want {
			t.Errorf("token endpoint %d: class=%v want %v (err %v)", tc.status, got, tc.want, err)
		}
	}
}

func testServiceAccount(t *testing.T, tokenURI string) []byte {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	pemKey := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	sa, _ := json.Marshal(map[string]string{
		"type": "service_account", "project_id": "p", "private_key_id": "k", "private_key": string(pemKey),
		"client_email": "sim@p.iam.gserviceaccount.com", "client_id": "1", "token_uri": tokenURI,
	})
	return sa
}

package gateway

import (
	"crypto/ed25519"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
)

// Shaped like the streamer's minified production bundle.
const audioJS = `var x=.12;playPcm(e){if(!this.node)return;const t=.12,i=this.base.getAudioContext().currentTime;null==this.nextAudioPlayTime&&(this.nextAudioPlayTime=i+t);let n=this.nextAudioPlayTime-i;n>.25&&(console.debug("Audio too far ahead, trimming latency"),this.nextAudioPlayTime=i+t,n=t),n<0&&(console.debug("Audio underrun"),this.nextAudioPlayTime=i+t)}`
const idrJS = `pollRequestIdr(){let e=!1;const t=1e3*this.decoder.decodeQueueSize/this.fps;return t>200&&this.decoder.decodeQueueSize>2&&(this.requestedIdr||(e=!0,this.reset()),console.debug(` + "`Requesting idr because of decode queue size(${this.decoder.decodeQueueSize})`" + `)),e}`

func TestPatchStreamerJS(t *testing.T) {
	pad := strings.Repeat("a=1;", 400) // keeps far-away code out of the patch window
	got := string(PatchStreamerJS([]byte(pad + audioJS + pad + idrJS)))
	if !strings.Contains(got, "const t=.06,") || !strings.Contains(got, "n>.15&&") {
		t.Fatalf("audio buffer not shrunk: %s", got[1600:1900])
	}
	if !strings.Contains(got, "t>100&&this.decoder") {
		t.Fatal("decode queue limit not lowered")
	}
	if strings.Count(got, "var x=.12") != 1 && !strings.Contains(got, "var x=.06") {
		t.Fatal("unexpected change")
	}
	// Code without the anchors is left as it is.
	other := "const a=.12,b=.25;if(q>200)f()"
	if string(PatchStreamerJS([]byte(other))) != other {
		t.Fatal("changed unrelated code")
	}
}

func TestGatewayTunesStreamerPages(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	up := http.NewServeMux()
	up.HandleFunc("/stream/stream.html", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") != "" {
			t.Errorf("conditional request reached the streamer: %v", r.Header)
		}
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("ETag", `"abc"`)
		w.Write([]byte(`<!doctype html><html><HEAD><script src="./config.js"></script></HEAD></html>`))
	})
	up.HandleFunc("/stream/app.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		w.Write([]byte(audioJS))
	})
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	ups := &http.Server{Handler: up}
	go ups.Serve(l)
	t.Cleanup(func() { ups.Close() })
	g, err := New(Options{HostID: "h1", TicketKey: func() ed25519.PublicKey { return pub }, Upstream: "http://" + l.Addr().String(), PathPrefix: "/stream", LandingPath: "/"})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(nil)
	srv.Config = g.Server("")
	srv.Start()
	t.Cleanup(srv.Close)
	e := &env{g: g, url: srv.URL, priv: priv}
	g.Allow(session.Lease{LeaseID: "l1", UserID: "u1"})
	c := client()
	get(t, c, e.url+"/nexus/connect?t="+e.tok("l1", "u1")) // eco preset

	req, _ := http.NewRequest("GET", e.url+"/stream/stream.html", nil)
	req.Header.Set("If-None-Match", `"abc"`)
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	buf := make([]byte, 4096)
	for {
		n, err := res.Body.Read(buf)
		b.Write(buf[:n])
		if err != nil {
			break
		}
	}
	res.Body.Close()
	html := b.String()
	if res.StatusCode != 200 || res.Header.Get("ETag") != "" {
		t.Fatalf("page: %d etag=%q", res.StatusCode, res.Header.Get("ETag"))
	}
	i, j := strings.Index(html, `"bitrate":5000`), strings.Index(html, "config.js")
	if i < 0 || j < 0 || i > j || !strings.Contains(html, `s.dataTransport="websocket"`) || !strings.Contains(html, `s.canvasRenderer=true`) {
		t.Fatalf("settings script missing or after the streamer's own scripts: %s", html)
	}
	if _, js := get(t, c, e.url+"/stream/app.js"); !strings.Contains(js, "const t=.06,") {
		t.Fatalf("script not tuned: %s", js)
	}
}

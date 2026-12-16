package gateway

// Low-latency tuning of the browser streamer (moonlight-web-stream) as the gateway serves it.
//
// The streamer keeps its stream settings in the browser (localStorage "mlSettings") and ignores
// the NEXUS quality preset, so the gateway adds a small script to its pages that writes the preset
// in once per gateway session: bitrate, 60 FPS, resolution, codec, the WebSocket transport (WebRTC
// can't get through the PC's network) and the low-latency canvas renderer. Changes the player makes
// in the streamer's own sidebar afterwards stick for the rest of that session.
//
// Its scripts also carry two fixed buffers that only cost delay here; the gateway shrinks them as
// it serves the files (each patch is found by the log text next to it, so a streamer version
// without that code is left alone):
//   - audio is scheduled 120 ms ahead and only trimmed back once it is 250 ms behind: now 60/150 ms;
//   - the video decoder only asks for a fresh keyframe once 200 ms of frames queue up: now 100 ms.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

// StreamPreset is what each NEXUS quality preset asks of the streamer. Keep it in step with
// PRESETS in apps/web/src/stream/quality.js. Bitrates stay modest on purpose: the stream goes over
// TCP (WebSocket through the Funnel), where more data than the link carries queues up as delay.
type StreamPreset struct {
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	FPS         int    `json:"fps"`
	BitrateKbps int    `json:"bitrate"`
	Codec       string `json:"codec"`
}

var StreamPresets = map[string]StreamPreset{
	"eco":      {Width: 1280, Height: 720, FPS: 60, BitrateKbps: 5000, Codec: "h264"},
	"balanced": {Width: 1920, Height: 1080, FPS: 60, BitrateKbps: 10000, Codec: "h264"},
	"quality":  {Width: 2560, Height: 1440, FPS: 60, BitrateKbps: 20000, Codec: "auto"},
}

const (
	audioAnchor = "Audio too far ahead"
	idrAnchor   = "Requesting idr because of decode queue size"
	maxPatch    = 32 << 20 // bigger bodies are passed through untouched
)

var (
	reAudioTarget = regexp.MustCompile(`([^\w.])0?\.12([^\w.])`)
	reAudioMax    = regexp.MustCompile(`([^\w.])0?\.25([^\w.])`)
	reIdrQueue    = regexp.MustCompile(`>\s*200\b`)
)

// prepareUpstream asks the streamer for plain, uncached page and script bodies so they can be
// tuned (it is on 127.0.0.1, so compression gains nothing there anyway).
func prepareUpstream(out *http.Request) {
	if out.Method != http.MethodGet || strings.EqualFold(out.Header.Get("Upgrade"), "websocket") {
		return
	}
	out.Header.Del("Accept-Encoding")
	out.Header.Del("If-None-Match")
	out.Header.Del("If-Modified-Since")
}

// tuneResponse is the proxy's ModifyResponse.
func tuneResponse(res *http.Response) error {
	if res.StatusCode != http.StatusOK || res.Request == nil || res.Request.Method != http.MethodGet {
		return nil
	}
	if ce := res.Header.Get("Content-Encoding"); ce != "" && ce != "identity" {
		return nil
	}
	ct := strings.ToLower(res.Header.Get("Content-Type"))
	isHTML := strings.Contains(ct, "text/html")
	isJS := strings.Contains(ct, "javascript")
	if !isHTML && !isJS {
		return nil
	}
	if res.ContentLength > maxPatch {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxPatch+1))
	_ = res.Body.Close()
	if err != nil {
		return err
	}
	if len(body) <= maxPatch {
		if isHTML {
			s, _ := res.Request.Context().Value(sessKey{}).(*gwSession)
			body = injectSettings(body, s)
		} else {
			body = PatchStreamerJS(body)
		}
		// The tuned body must not be cached under the streamer's validators.
		res.Header.Del("ETag")
		res.Header.Del("Last-Modified")
		res.Header.Set("Cache-Control", "no-cache")
	}
	res.Body = io.NopCloser(bytes.NewReader(body))
	res.ContentLength = int64(len(body))
	res.Header.Set("Content-Length", strconv.Itoa(len(body)))
	return nil
}

// PatchStreamerJS shrinks the streamer's audio and video-queue buffers (see the file comment).
func PatchStreamerJS(js []byte) []byte {
	js = patchNear(js, audioAnchor, 600, 400, func(win []byte) []byte {
		win = reAudioTarget.ReplaceAll(win, []byte("${1}.06${2}"))
		return reAudioMax.ReplaceAll(win, []byte("${1}.15${2}"))
	})
	js = patchNear(js, idrAnchor, 300, 0, func(win []byte) []byte {
		return reIdrQueue.ReplaceAll(win, []byte(">100"))
	})
	return js
}

// patchNear applies fix to the bytes around each occurrence of anchor.
func patchNear(js []byte, anchor string, before, after int, fix func([]byte) []byte) []byte {
	a := []byte(anchor)
	from := 0
	for {
		i := bytes.Index(js[from:], a)
		if i < 0 {
			return js
		}
		i += from
		lo, hi := max(0, i-before), min(len(js), i+len(a)+after)
		win := fix(append([]byte(nil), js[lo:hi]...))
		out := make([]byte, 0, len(js)+len(win)-(hi-lo))
		out = append(append(append(out, js[:lo]...), win...), js[hi:]...)
		from = lo + len(win)
		js = out
	}
}

var headTag = regexp.MustCompile(`(?i)<head[^>]*>`)

// injectSettings adds the settings script at the top of a streamer page, before its own scripts.
func injectSettings(page []byte, s *gwSession) []byte {
	if s == nil {
		return page
	}
	tag := []byte("<script>" + settingsScript(s.id, s.preset) + "</script>")
	if loc := headTag.FindIndex(page); loc != nil {
		out := make([]byte, 0, len(page)+len(tag))
		return append(append(append(out, page[:loc[1]]...), tag...), page[loc[1]:]...)
	}
	return append(tag, page...)
}

func settingsScript(sessionID, preset string) string {
	p, ok := StreamPresets[preset]
	if !ok {
		p = StreamPresets["balanced"]
	}
	cfg, _ := json.Marshal(map[string]any{"mark": shortMark(sessionID, preset), "p": p})
	// Runs before the streamer reads its settings. Never streams more pixels than the screen has.
	return `(function(c){try{var K="mlSettings",M="nexus.latencyApplied";if(localStorage.getItem(M)===c.mark)return;` +
		`var s={};try{s=JSON.parse(localStorage.getItem(K)||"{}")||{}}catch(e){}var p=c.p,` +
		`sw=Math.round((screen.width||p.width)*(window.devicePixelRatio||1)),w=Math.max(1280,Math.round(Math.min(p.width,sw)/16)*16),` +
		`h=Math.round(w*9/16/2)*2,b=Math.round(p.bitrate*Math.pow(w/p.width,1.5));` +
		`s.bitrate=b;s.fps=p.fps;s.videoSize="custom";s.videoSizeCustom={width:w,height:h};s.videoCodec=p.codec;` +
		`s.dataTransport="websocket";s.canvasRenderer=true;s.canvasVsync=false;s.forceVideoElementRenderer=false;` +
		`localStorage.setItem(K,JSON.stringify(s));localStorage.setItem(M,c.mark)}catch(e){}})(` + string(cfg) + `);`
}

// shortMark identifies the session without putting its cookie value in the page.
func shortMark(sessionID, preset string) string {
	if len(sessionID) > 8 {
		sessionID = sessionID[:8]
	}
	return sessionID + ":" + preset
}

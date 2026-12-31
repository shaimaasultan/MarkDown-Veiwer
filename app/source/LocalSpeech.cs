using System;
using System.Collections.Generic;
using System.Linq;
using System.Speech.Synthesis;
using System.Text;

static class LocalSpeech
{
    static readonly object gate = new object();
    static SpeechSynthesizer engine;
    static string owner;
    static readonly Dictionary<string, string> voices = new Dictionary<string, string>();
    static string Quote(string s) { return "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n").Replace("\t", "\\t").Replace("<", "\\u003c") + "\""; }
    static void Init()
    {
        if (engine != null) return;
        var created = new SpeechSynthesizer();
        foreach (InstalledVoice v in created.GetInstalledVoices())
            if (v.Enabled && v.VoiceInfo != null) voices[v.VoiceInfo.Name] = v.VoiceInfo.Culture.Name;
        engine = created;
    }
    public static string Request(Func<string,string> arg)
    {
        lock (gate)
        {
            try
            {
                Init();
                string action = arg("action"), session = arg("session");
                if (action == "voices")
                    return "{\"voices\":[" + string.Join(",", voices.Select(v => "{\"name\":" + Quote(v.Key) + ",\"culture\":" + Quote(v.Value) + "}")) + "]}";
                if (session == null || session.Length != 32 || session.Any(c => !Uri.IsHexDigit(c))) return "{\"ok\":false}";
                if (action == "stop") { if (owner == session) { engine.SpeakAsyncCancelAll(); owner = null; } }
                else if (action == "pause") { if (owner == session && engine.State == SynthesizerState.Speaking) engine.Pause(); }
                else if (action == "resume") { if (owner == session && engine.State == SynthesizerState.Paused) engine.Resume(); }
                else if (action == "state") return "{\"ok\":true,\"done\":" + (owner != session || engine.State == SynthesizerState.Ready ? "true" : "false") + "}";
                else if (action == "play")
                {
                    string voice = arg("voice"), text = arg("text");
                    int rate;
                    if (voice == null || !voices.ContainsKey(voice) || string.IsNullOrWhiteSpace(text) || text.Length > 1500 || !int.TryParse(arg("rate"), out rate) || rate < -5 || rate > 5)
                        return "{\"ok\":false}";
                    engine.SpeakAsyncCancelAll();
                    engine.SelectVoice(voice); engine.Rate = rate; owner = session;
                    // SpeakAsync(string) treats input as plain text, never as SSML.
                    engine.SpeakAsync(text);
                }
                else return "{\"ok\":false}";
                return "{\"ok\":true}";
            }
            catch { return "{\"ok\":false,\"error\":\"Windows desktop speech is unavailable.\"}"; }
        }
    }
    public static void Shutdown()
    {
        lock (gate) { if (engine != null) { engine.SpeakAsyncCancelAll(); engine.Dispose(); engine = null; } }
    }
}
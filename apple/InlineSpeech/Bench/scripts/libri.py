import json, sys, os, urllib.request, subprocess, time
def get(u):
  for a in range(6):
    try: return json.load(urllib.request.urlopen(u, timeout=60))
    except urllib.error.HTTPError as e:
      if e.code != 429: raise
      time.sleep(10 * (a + 1))
  raise SystemExit("rate limited")
out = sys.argv[1]; d = os.path.join(out, "libri-other"); os.makedirs(d, exist_ok=True)
items = []
rows = []
for off in range(0, 2900, 95):
  rows += get(f"https://datasets-server.huggingface.co/rows?dataset=openslr/librispeech_asr&config=other&split=test&offset={off}&length=1")["rows"]; time.sleep(1.5)
seen = set()
for r in rows:
  row = r["row"]
  if row["speaker_id"] in seen: continue   # one utterance per speaker for variety
  seen.add(row["speaker_id"])
  i = len(items); raw = os.path.join(d, f"{i:03d}.flac"); m4a = os.path.join(d, f"{i:03d}.m4a")
  urllib.request.urlretrieve(row["audio"][0]["src"], raw)
  subprocess.run(["ffmpeg","-loglevel","error","-y","-i",raw,"-ac","1","-ar","48000","-c:a","aac","-b:a","64k",m4a], check=True)
  os.remove(raw)
  items.append({"set":"libri-other","lang":"en","file":m4a,"ref":row["text"]})
  if len(items) >= 30: break
json.dump(items, open(os.path.join(d, "manifest.json"), "w"), indent=1)
print("libri", len(items))

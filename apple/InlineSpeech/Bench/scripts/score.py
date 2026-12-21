import json, re, sys, unicodedata, statistics as st
ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()
def words(n):
  if n < 20: return ONES[n]
  if n < 100: return TENS[n // 10] + ("" if n % 10 == 0 else " " + ONES[n % 10])
  if n < 1000: return ONES[n // 100] + " hundred" + ("" if n % 100 == 0 else " " + words(n % 100))
  for div, name in ((10**9, "billion"), (10**6, "million"), (1000, "thousand")):
    if n >= div: return words(n // div) + " " + name + ("" if n % div == 0 else " " + words(n % div))
def numfix(s):
  s = re.sub(r"(\d),(\d{3})", r"\1\2", s)
  s = re.sub(r"(\d+):(\d\d)", lambda m: words(int(m[1])) + ("" if m[2] == "00" else " " + words(int(m[2]))), s)
  s = re.sub(r"(\d+)\.(\d+)", lambda m: words(int(m[1])) + " point " + " ".join(ONES[int(c)] for c in m[2]), s)
  s = re.sub(r"(\d+)%", lambda m: words(int(m[1])) + " percent", s)
  s = re.sub(r"\$(\d+)", lambda m: words(int(m[1])) + " dollars", s)
  return re.sub(r"\d+", lambda m: words(int(m[0])), s)
EN_SUBS = {"ok": "okay", "o k": "okay", "mr": "mister", "dr": "doctor", "vs": "versus", "uh": "", "um": "", "hmm": "", "mm": ""}
def norm_en(s):
  s = unicodedata.normalize("NFKC", s).lower().replace("’", "'")
  s = numfix(s)
  s = re.sub(r"[-_/]", " ", s)
  s = re.sub(r"[^a-z0-9' ]", " ", s)
  s = re.sub(r"'(s|re|ve|ll|d|m|t)\b", r"'\1", s).replace("'", "")
  toks = [EN_SUBS.get(t, t) for t in s.split()]
  return " ".join(t for t in toks if t)
FA_MAP = str.maketrans({"ك": "ک", "ي": "ی", "ى": "ی", "ة": "ه", "ۀ": "ه", "أ": "ا", "إ": "ا", "ٱ": "ا", "‌": " ",
  **{chr(0x6F0 + i): str(i) for i in range(10)}, **{chr(0x660 + i): str(i) for i in range(10)}})
def norm_fa(s):
  s = unicodedata.normalize("NFKC", s).translate(FA_MAP)
  s = re.sub(r"[ً-ٰٟـ]", "", s)
  s = re.sub(r"[^\w\s]", " ", s)
  return " ".join(s.split()).lower()
def merge_compounds(hyp, ref):
  # "test flight" vs "testflight": spacing of product names is not a recognition error.
  vocab = set(ref.split()); toks = hyp.split(); out = []; i = 0
  while i < len(toks):
    if i + 1 < len(toks) and toks[i] + toks[i + 1] in vocab and toks[i] not in vocab:
      out.append(toks[i] + toks[i + 1]); i += 2
    else:
      out.append(toks[i]); i += 1
  return " ".join(out)
def ed(a, b):
  prev = list(range(len(b) + 1))
  for i, x in enumerate(a, 1):
    cur = [i]
    for j, y in enumerate(b, 1): cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x != y)))
    prev = cur
  return prev[-1]
rows = []
for path in sys.argv[1:]:
  r = json.load(open(path)); by = {}
  for it in r["items"]:
    n = norm_fa if it["lang"] == "fa" else norm_en
    ref, hyp = n(it["ref"]), n(it["hyp"])
    hyp = merge_compounds(hyp, ref)
    d = by.setdefault(it["set"], {"we": 0, "wn": 0, "ce": 0, "cn": 0, "lat": [], "aud": 0, "proc": 0, "err": 0})
    d["we"] += ed(ref.split(), hyp.split()); d["wn"] += len(ref.split())
    d["ce"] += ed(ref.replace(" ", ""), hyp.replace(" ", "")); d["cn"] += len(ref.replace(" ", ""))
    d["lat"].append(it["seconds"]); d["aud"] += it["audioSeconds"]; d["proc"] += it["seconds"]; d["err"] += bool(it.get("error"))
  for s, d in sorted(by.items()):
    rows.append({"variant": r["variant"], "set": s, "wer": 100 * d["we"] / max(1, d["wn"]), "cer": 100 * d["ce"] / max(1, d["cn"]),
      "p50": st.median(d["lat"]), "p90": sorted(d["lat"])[int(0.9 * (len(d["lat"]) - 1))], "rtfx": d["aud"] / max(1e-9, d["proc"]),
      "n": len(d["lat"]), "errors": d["err"], "prepare": r["prepareSeconds"], "first": r["firstRunSeconds"], "rssMB": r["peakRSSMB"]})
print(f"{'variant':16} {'set':12} {'WER%':>6} {'CER%':>6} {'p50s':>6} {'p90s':>6} {'RTFx':>6} {'n':>3} {'err':>3} {'load s':>7} {'RSS MB':>7}")
for x in rows:
  print(f"{x['variant']:16} {x['set']:12} {x['wer']:6.1f} {x['cer']:6.1f} {x['p50']:6.2f} {x['p90']:6.2f} {x['rtfx']:6.0f} {x['n']:3} {x['errors']:3} {x['prepare']:7.1f} {x['rssMB']:7.0f}")
json.dump(rows, open("scores.json", "w"), indent=1)

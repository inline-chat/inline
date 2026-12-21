import json, os, subprocess, sys
out = os.path.join(sys.argv[1], "chat")
lines = [
 "Hey, can you take a look at the PR for the sidebar fix before lunch?",
 "I just pushed the new build to TestFlight, let me know if the crash is gone.",
 "The server deploy failed again because the migration timed out on PlanetScale.",
 "Let's move the standup to 3:30 tomorrow, I have a dentist appointment in the morning.",
 "Can you send me the Figma link for the new onboarding screens?",
 "I think we should ship this behind a flag and turn it on for the Pro spaces first.",
 "Thanks, that worked. The voice messages are uploading way faster now.",
 "Ping Dena when the macOS beta is ready so she can test the composer.",
 "We spent about 2,400 dollars on Soniox last month, mostly from grid calls.",
 "The API returns a 404 when the chat ID is missing, not a 500.",
 "Remind me to review the Swift concurrency warnings in InlineKit on Friday.",
 "Honestly I don't love the new icon, it looks a bit blurry on the dark sidebar.",
 "Can we get a quick call at 10, I want to walk through the bridge logs.",
 "The bot keeps replying twice in the thread, I think the webhook fires two times.",
 "OK, merging now. If CI goes red, just revert the commit and ping me.",
 "Our latency on the iPhone 17 is around 80 milliseconds, which feels instant.",
 "Please don't delete the old branch yet, Mo still needs the screenshots from it.",
 "Did anyone try the new Claude model with the CLI? It seems way better at Rust.",
 "I'll be offline for an hour, my flight to Berlin boards at 6.",
 "Let's call the feature Threads, not Topics, it's simpler for new users.",
 "The Redis cache is full, so we're evicting sessions every few minutes.",
 "Can you check why the unread badge doesn't clear after I open the chat on my Mac?",
 "Great work everyone, we shipped version 1.4 with albums and subtitles today.",
 "Quick question, is the Hetzner box in Finland or Germany?",
]
voices = ["Samantha", "Daniel", "Karen", "Reed (English (US))", "Flo (English (US))", "Rishi", "Tara", "Eddy (English (UK))", "Shelley (English (US))", "Sandy (English (UK))", "Aman", "Rocko (English (US))"]
items = []
for i, text in enumerate(lines):
  v = voices[i % len(voices)]
  aiff = os.path.join(out, f"{i:03d}.aiff"); m4a = os.path.join(out, f"{i:03d}.m4a")
  subprocess.run(["say", "-v", v, "-r", "185", "-o", aiff, text], check=True)
  # light room noise + laptop-mic band limit, then app-like AAC
  subprocess.run(["ffmpeg","-loglevel","error","-y","-i",aiff,"-f","lavfi","-i","anoisesrc=color=pink:amplitude=0.02:seed=%d" % i,
    "-filter_complex","[0:a]aresample=48000,highpass=f=120,lowpass=f=7000[s];[1:a]aresample=48000[n];[s][n]amix=inputs=2:duration=first:weights=1 1[m]",
    "-map","[m]","-ac","1","-c:a","aac","-b:a","64k",m4a], check=True)
  os.remove(aiff)
  items.append({"set":"chat-tts","lang":"en","file":m4a,"ref":text,"voice":v})
json.dump(items, open(os.path.join(out, "manifest.json"), "w"), indent=1)
print("chat", len(items))

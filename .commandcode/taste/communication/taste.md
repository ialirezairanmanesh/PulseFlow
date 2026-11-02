# Communication Preferences

- Communicates in Persian (Farsi), mixing in English technical terms/URLs; expects replies in Persian. Confidence: 0.8
- Prefers explanations in plain, simple, jargon-free language ("به زبان ساده", "خیلی ساده بگو") rather than dense technical detail. Confidence: 0.65
- After the agent completes a batch of changes, wants a recap of what was done (explicitly asks "میشه بگی چکار کردی؟" / "چکار کردی؟") — i.e. a plain summary of the changes, not just the final artifact. Confidence: 0.55
- After a new tool/feature is built, wants a short "how do I use it" quickstart — the minimal copy-paste command (e.g. the `make <target>` invocation from the repo root) and what the output looks like — not just a description of the implementation. Confidence: 0.6
- Asks whether work was actually shipped ("منتشرشونم کردی؟") and expects an explicit status breakdown of what is and isn't published (local file only / committed / pushed / npm / pub.dev) rather than assuming changes are live. Confidence: 0.55
- Communicates in very short, high-level bursts — frequently a single word ("ادامه", "continue") or one sentence — and expects the agent to carry on from prior context without asking for more detail; grants quick, terse go-aheads ("اره لطفا", "خب طبق پیشنهاد خودت پیش برو"). Confidence: 0.55

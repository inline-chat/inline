//! A finished recording: only the full-context pass, piece by piece.
//!
//! Silero VAD marks speech over the whole file first. Then each piece runs from the end of the last one to the end of the sentence: a pause where
//! the end-of-turn head says the speaker has finished (asked at 0.24 s into each pause, as live), or 3 s of silence; at
//! most 20 s. It is decoded with the live session's pause compression and left context (a piece the head ended: from
//! the encoder output the head read, `next_here`); a piece cut at 20 s keeps
//! its words up to the last . ? ! (else up to its longest pause) and the rest is decoded again with the next piece,
//! as the live session does.

use alloc::format;
use alloc::vec::Vec;

use crate::model::Token;

use crate::session::{CAP, FR, PAD, SR, close, compress, longest_pause, open_end};
use crate::text::{W, balance_quotes, cap, end_mark, heard_until, is_end, show_quotes, spans, trim_trail, units, words};
use crate::vad::{CHUNK, VadState};
use crate::{Models, Word, allowed};

/// Frames of silence that end a sentence.
const LONG: usize = 75;

/// Recognition of a whole recording; an iterator over its pieces' final words, in order.
pub struct Transcription<'m> {
    m: &'m Models,
    audio: Vec<f32>, // whole frames
    vf: Vec<bool>,
    lang: usize,
    langs: Vec<usize>, // places among the model's languages; the recognizer picks among them for each piece
    beam: usize,
    open0: usize, // frame where the next piece starts
    ctx: usize,   // frames of left context for it
    ended: bool,
    last_end: f64, // end of the last word given out (s)
    para: crate::tinypar::ParaState,
    pending: alloc::collections::VecDeque<(Vec<Word>, usize)>, // multi-piece lookahead (~4 pieces) when tinypar is bound
    eof: bool,
}

impl<'m> Transcription<'m> {
    /// `audio`: 16 kHz. `langs`: as for [`crate::Session::new`] (with several, the recognizer picks for each piece).
    /// `beam`: beam width of the decoding ([`crate::DEFAULT_BEAM`]; 1: greedy, fastest).
    pub fn new(m: &'m Models, audio: &[f32], langs: &[&str], beam: usize) -> Transcription<'m> {
        let mut a = audio.to_vec();
        a.resize(a.len().div_ceil(FR as usize) * FR as usize, 0.0);
        // speech flags per 40 ms frame, from p > vad_on until p <= vad_off (as live)
        let (vad_on, vad_off) = (m.asr.vad_on, m.asr.vad_off);
        let mut vf = Vec::with_capacity(a.len() / FR as usize);
        let (mut st, mut on, mut done) = (VadState::new(), false, 0);
        for f in 0..a.len() / FR as usize {
            let end = (f + 1) * FR as usize;
            while done + CHUNK <= end {
                let p = m.vad.chunk(&mut st, &a[done..done + CHUNK]);
                on = p > vad_on || (on && p > vad_off);
                done += CHUNK;
            }
            vf.push(on);
        }
        let langs = allowed(m, langs);
        Transcription {
            m, audio: a, vf, lang: langs[0], langs, beam: beam.max(1), open0: 0, ctx: 0, ended: true, last_end: 0.0,
            para: crate::tinypar::ParaState::new(), pending: alloc::collections::VecDeque::new(), eof: false,
        }
    }

    /// The language's code (with several: of the last piece).
    pub fn lang(&self) -> &str {
        self.m.code(self.lang)
    }

    /// Audio length (s).
    pub fn duration(&self) -> f32 {
        self.audio.len() as f32 / SR as f32
    }

    /// Where the next piece starts (s): progress.
    pub fn position(&self) -> f32 {
        (self.open0 as i64 * FR) as f32 / SR as f32
    }

    /// The words out, timed by [`spans`] from the last word given out.
    fn out(&mut self, ws: &[W]) -> Vec<Word> {
        let vf = &self.vf;
        let ws = units(ws.to_vec(), self.m.asr.langs[self.lang].units); // Khmer syllables, Chinese characters
        let sp = spans(&ws, self.last_end, |f| usize::try_from(f).ok().and_then(|i| vf.get(i).copied()));
        if let Some(&(_, e)) = sp.last() {
            self.last_end = e as f64;
        }
        ws.into_iter().zip(sp).map(|(w, (start, end))| Word { text: show_quotes(w.w, &self.m.asr.langs[self.lang]), start, end, join: w.join }).collect()
    }
}

impl Iterator for Transcription<'_> {
    type Item = Vec<Word>;

    fn next(&mut self) -> Option<Vec<Word>> {
        let m = self.m;
        if let Some(ref para) = m.para {
            // Buffer up to 4 upcoming pieces (~10-16 sentences) so tinypar has rich bidirectional future context!
            while !self.eof && self.pending.len() < 5 {
                match m.with_threads(|| self.next_here()) {
                    Some(w) => self.pending.push_back((w, self.lang)),
                    None => self.eof = true,
                }
            }
            let (cur_w, cur_lang) = self.pending.pop_front()?;
            let mut la_words = Vec::new();
            for (pw, _) in &self.pending {
                la_words.extend_from_slice(pw);
            }
            let la_sents = crate::tinypar::ParaState::split_texts(&la_words);
            return Some(self.para.format_piece(para, cur_w, &la_sents, m.code(cur_lang)));
        }
        m.with_threads(|| self.next_here())
    }
}

impl Transcription<'_> {
    fn next_here(&mut self) -> Option<Vec<Word>> {
        let n = self.vf.len();
        // one language: when the end-of-turn head ends the sentence, the piece is decoded from the encoder output the
        // head has just read: one encoder pass, not two. That audio ends 0.24 s into the pause, with no silence added
        // (the head needs it so: with 0.8 s more silence heard, its P falls from ~0.95 to ~0.4); the words come out
        // the same or better (FLEURS, LibriSpeech, Golos, VOA: WER within +-0.3 of decoding the piece again with the
        // silence added, no last words lost)
        let share = self.langs.len() == 1 && self.m.asr.has_head();
        loop {
            let first = (self.open0..n).find(|&i| self.vf[i])?;
            // the piece: up to 3 s of silence, at most CAP of audio from its first speech
            let cap_end = first + (CAP / FR) as usize;
            let (mut b, mut quiet, mut eou) = (first, 0, false);
            let mut pre = None; // the frame map and encoder output the head read
            let mut heard = None; // and where its audio stops (s)
            while b < n && b < cap_end && quiet < LONG {
                quiet = if self.vf[b] { 0 } else { quiet + 1 };
                b += 1;
                // 0.24 s into a pause: has the speaker finished? (the turn so far, <= 30 s; ended at 0.48 s of silence)
                if quiet == 6 && self.m.asr.has_head() && self.vf[b..(b + 6).min(n)].iter().all(|v| !v) {
                    let p = if share && self.ctx == 0 {
                        // the turn as a decoding hears it (long silences cut), up to this point of the pause
                        let (mut x, map) = compress(&self.audio[self.open0 * FR as usize..b * FR as usize], &self.vf[self.open0..b], self.open0 as i64);
                        x.truncate(map.len() * FR as usize);
                        let e = self.m.asr.encode_audio(&x, self.lang);
                        let p = e.as_ref().and_then(|(enc, te)| self.m.asr.head_on(enc, *te, self.lang).1);
                        if p.is_some_and(|p| p > 0.5) {
                            pre = e.map(|e| (map, e));
                            heard = Some((b as i64 * FR) as f64 / SR as f64);
                        }
                        p
                    } else {
                        let from = self.open0.max(b.saturating_sub(750));
                        self.m.eou(&self.audio[from * FR as usize..b * FR as usize], self.lang)
                    };
                    if p.is_some_and(|p| p > 0.5) {
                        b = (b + 6).min(n);
                        eou = true;
                        break;
                    }
                }
            }
            let end = eou || quiet >= LONG; // the sentence is over: a dot if the model wrote none
            let full = !end && b >= cap_end && b < n; // cut short: more speech may follow
            let last = !end && b >= n; // the audio ends inside the sentence
            let a = self.open0.saturating_sub(self.ctx);
            let (tk, picked, map) = match pre {
                Some((map, (enc, te))) => (self.m.asr.search(&enc, te, self.lang, self.beam, false), Some(self.lang), map),
                None => {
                    let (x, map) = compress(&self.audio[a * FR as usize..b * FR as usize], &self.vf[a..b], a as i64);
                    let (tk, picked) = self.m.full(&x, &self.langs, self.beam, false);
                    (tk, picked, map)
                }
            };
            if let Some(l) = picked {
                self.lang = l;
            }
            let tk: Vec<Token> = tk.iter().map(|t| Token { frame: map[(t.frame as usize).min(map.len() - 1)] as u32, ..*t }).collect();
            // the left context's own words are dropped
            let o0 = (self.open0 as i64 * FR) as f64 / SR as f64 - 0.02;
            let mut ws: Vec<W> = words(&self.m.asr.pieces, &tk, 0.0).into_iter().filter(|w| w.t >= o0).collect();
            if let (Some(t), Some(w)) = (heard, ws.last_mut()) {
                heard_until(w, t);
            }
            let (keep, next, ctx) = if !full || ws.len() < 2 {
                // a sentence end or the end of the audio
                if end {
                    if let Some(last) = ws.last_mut() {
                        if !is_end(&last.w, &self.m.asr.langs[self.lang]) {
                            last.w = format!("{}{}", trim_trail(&last.w, &self.m.asr.langs[self.lang]), end_mark(&self.m.asr.langs[self.lang]));
                        }
                    }
                } else if last && ws.last().is_some_and(|w| open_end(&w.w, &self.m.asr.langs[self.lang])) {
                    // the audio ends inside the sentence, with no mark or a plain full stop: the end-of-turn head (as
                    // live, on the turn with at least 0.24 s of silence after it) gives a full stop if the speaker had
                    // finished, "..." if not
                    let from = self.open0.max(b.saturating_sub(750));
                    let mut turn = self.audio[from * FR as usize..b * FR as usize].to_vec();
                    turn.resize(turn.len() + (PAD as usize - quiet.min(PAD as usize)) * FR as usize, 0.0);
                    if let (Some(p), Some(w)) = (self.m.eou(&turn, self.lang), ws.last_mut()) {
                        w.w = close(&w.w, p > 0.5, &self.m.asr.langs[self.lang]);
                    }
                }
                (ws.len(), b, 0)
            } else if let Some(j) = (0..ws.len() - 1).rev().find(|&j| is_end(&ws[j].w, &self.m.asr.langs[self.lang])) {
                (j + 1, cut(&ws, j), (SR / FR) as usize)
            } else {
                let j = longest_pause(&ws).unwrap_or(ws.len() - 2);
                (j + 1, cut(&ws, j), (4 * SR / FR) as usize)
            };
            let next = next.max(self.open0 + 1);
            ws.truncate(keep);
            self.open0 = next;
            self.ctx = ctx;
            if ws.is_empty() {
                continue;
            }
            let ended = is_end(&ws[ws.len() - 1].w, &self.m.asr.langs[self.lang]);
            if self.ended {
                ws[0].w = cap(&ws[0].w);
            }
            let out = self.out(&balance_quotes(ws));
            self.ended = ended;
            return Some(out);
        }
    }
}

/// Frame halfway between word j and j + 1.
fn cut(ws: &[W], j: usize) -> usize {
    ((ws[j].te + ws[j + 1].t) / 2.0 / 0.04 + 0.5) as usize
}

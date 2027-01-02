# tvctl-agent

Talk with your TV. A voice agent for [tvctl](https://github.com/yusukeshib/tvctl):
you speak naturally, it answers with its voice and drives the player (search,
play, pause, seek, volume, subtitles, ...). It can only use its own tools
(tvctl and web search); it never gets a shell or a browser.

The conversation is one OpenAI Realtime speech-to-speech session
(`gpt-realtime-2.1`), like the ChatGPT app's voice mode: the model decides when
you have finished speaking, answers at once, calls the tools, and stops when you
talk over it. Needs `OPENAI_API_KEY` (from the environment or your login shell).

Work in progress. macOS 26 or later on Apple silicon.

## Parts

- `voice/`: `tvctl-voice`, a Swift helper. It streams the default microphone
  with Apple's voice processing (echo cancellation, so the agent does not hear
  itself) and plays the agent's speech. JSON lines on stdin/stdout.
- `src/`: the agent daemon (Node.js, TypeScript): the Realtime session
  (`realtime.ts`), the tools (`tools.ts`), and which turns are for the agent (`utterance.ts`).

## Install

```sh
scripts/install-launchd.sh          # builds the helper, installs a launchd agent (starts at login)
scripts/install-launchd.sh uninstall
```

Configuration: `~/.config/tvctl-agent/config.toml` (see `config.example.toml`;
every key is optional). Log: `~/Library/Logs/tvctl-agent/agent.log`.

Try one typed message (text only, no microphone):

```sh
node src/main.ts --text "一時停止して"
```

While the agent speaks, `tvctl duck` lowers the player (`speech.duck_level`).

## What it keeps

Every answer sends the whole session to the model again: the instructions, the tools and the conversation. To
keep that small, a session starts with an empty conversation and only this about the past:

- the last things watched, from `tvctl recent` (`plays.ts`): title, URL and where each was left. `go_back`
  reopens the last thing really watched, where it was left.
- the last searches, from the journal, so that "さっきの検索に戻って" works: `go_back` shows the results behind the
  video, or does the search before the shown one again.

The journal (`~/Library/Application Support/tvctl-agent/journal.jsonl`, `journal.ts`) records what you said to the
agent, what it answered and what it did, for 30 days; ignored turns are not in it. The program writes it, not the
model, and nothing said is in a session's instructions: the model looks it up with `recall`, which
shows what was watched, searched, said and done together (`recall.ts`): for some days with much in them an overview
by day, and when nothing is found, what there is instead. So the agent cannot make itself a lasting rule. (It once saved "react only when called by name", and then
answered nobody for hours, restarts included.) Lasting wishes go into `instructions` in the config file; what you
say about how to behave holds until the session ends.

`go_back` is refused when the last words name a time ("10秒戻って") or do not ask to go back at all: the model
sometimes took those for it and opened an earlier video.

In the same way "止めて" pauses even when the model chose to stop, and `play` is refused when the user only agreed
("そう") after a search. These are the only words the program itself acts on. Everything else is the model's judgment: the instructions tell it how things work and a few principles,
not what to do for which phrase, and the tools answer with what helps to decide the next step.

An answer that was looked up but only written is spoken all the same. An announcement ("検索するね") is not: saying it
would end the turn with nothing done, so the model is told once to do it instead.

`play` goes on where something was left, unless you ask for the beginning.

Within a session, the server drops the oldest half of the conversation when it passes
`realtime.max_conversation_tokens`. A session lasts at most 60 minutes; the agent renews it at a quiet moment.
The server may also end one in the middle of a conversation. The next session is then told the last 5 minutes
from the journal, and answers a turn that got no answer, once.

## Turns

The Realtime session detects when you stop speaking, but the agent answers only after the transcript
shows the turn is meant for it: empty turns, fillers ("ええ", "うん") and fragments in other scripts or
lone foreign words (what the microphone makes of TV audio and room noise) are logged as `[ignored]` and
get no answer; a name spelled in letters ("VIVANT") right after a request does. While a video plays in view (not paused, and not behind the home), a turn must also sound like
a request (a command, a number, a service, a question about what is on), or follow one within 20 seconds:
the rest is the TV's own sound or people talking. Before each answer the model is told what the player shows (`Player now: ...`) when
that changed, so "次の曲" or "これ何?" are read against what is on.

The transcript is separate from what the model hears: it decides which turns are answered and is shown on the TV.
The model does not get the transcript: tried with synthetic speech, a wrong one misled it where it had heard well.
The transcriber gets no prompt or keywords, since it then "hears" those in noise and silence.

The agent acts without talking: answers are requested as text and never spoken, and only the `speak` tool is
heard, for answers to questions and for failures. After a successful play, pause, seek, volume or window
command the model is not asked for anything more.

A search shows its results on the TV's home, numbered from 1, and `play` takes the number and reads the URL
from `tvctl status`: the model cannot miscopy a URL, and "3番" means what the user sees, also after a search
with the mouse.

## On the TV

One line at the top, the same over the home and over what plays, shows at once the newest thing the agent hears or
calls (`activity.ts`, `tvctl activity`): that someone speaks, the words, and the tvctl command as it is
(`search tver VIVANT`), or the tool where there is no command (`web_search`, `recall`, `speak`). Results are not
shown, as the screen has them, but errors are. An ignored turn is shown, with the reason, only within 20 seconds of a
request: else the TV's own talk would fill the screen. With a tvctl without `activity` only the line is missing.

## Logs

`agent.log` has one readable line per event: each turn of speech (`[turn]`), what the model heard
(`[heard]`), each response with its status, latency and token use (`[response]`), the context it had
(item counts), spoken answers (`[answer]`), interruptions with how much was heard (`[interrupt]`), tool
runs with their result and duration (`[tool]`), and session starts, renewals and reconnects (`[session]`).

The full trace of each run is in `~/Library/Logs/tvctl-agent/traces/<run>/events.jsonl`: every
Realtime event both ways (the instructions included, audio left out) plus the agent's own events, such
as `agent.context` (the conversation the model had when each response started). With `log.audio = true`
the run also keeps WAV files of what the model heard and said. For example:

```sh
cd ~/Library/Logs/tvctl-agent/traces/$(ls -t ~/Library/Logs/tvctl-agent/traces | head -1)
jq -c 'select(.type == "response.done") | .response | {status, status_details, usage}' events.jsonl
jq -c 'select(.type == "agent.context") | .items' events.jsonl | tail -1
```

## voice helper

```sh
cd voice && swift build -c release
.build/release/tvctl-voice devices     # input devices
.build/release/tvctl-voice converse    # stream the microphone, play speech (see --help)
```

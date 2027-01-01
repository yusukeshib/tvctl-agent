// Which transcribed turns deserve an answer. The microphone also hears the TV and the room, and the
// transcriber turns noise into fragments ("안녕하세요.", "Başlı.", "beginner", "ええ。"). Answering those made
// the agent pause, seek or chatter on its own, so they are dropped before the model is asked to respond.

const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
const otherScripts = /[\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Greek}\p{Script=Hebrew}]/u;
/** Fillers and back-channel sounds that are never a request on their own. */
const fillers = new Set(["え", "ええ", "えー", "あ", "あー", "ああ", "あの", "あのー", "う", "うー", "うん", "お", "おお", "おー", "ん", "んー", "ふーん", "へー", "ほう"]);

/** What people say to a TV: its commands, numbers of results and episodes, services, and questions about what is on. */
const requests = [
	// Asking for something to be done.
	/(して|してよ|してくれ|してくれる|してください|してほしい|てみて|ちょうだい|お願い|お願いします|頼む|見せて|出して|変えて|入れて|待って)[\p{P}\s]*$/u,
	// The player.
	/再生|停止|止め|止まっ|止ま[らる]|ポーズ|閉じ|開い|開け|流し|かけて|つけて|消し|消え|戻し|戻っ|戻る|進め|進ん|飛ばし|スキップ|早送り|巻き戻|次の|つぎの|前の|続き|最初から|もう(一回|一度|1回|1度|ちょっと|少し)/u,
	/音量|音.{0,2}(大き|小さ|上げ|下げ|消)|ボリューム|ミュート|うるさ|字幕|吹き?替え|倍速|画質|画面|フルスクリーン|ホーム|プレイヤー|テレビ|TV/iu,
	// Finding something.
	/やめ[てろ]|ストップ|スクロール|検索|探し|調べ|見たい|観たい|聞きたい|聴きたい|見せ|おすすめ|オススメ|最新|ニュース|エピソード|番組|動画|ドラマ|アニメ|映画|音楽|曲|やつ|(ある|あった|ない)(か|かな|の)?[?？]/u,
	/youtube|ユーチューブ|netflix|ネットフリックス|ネトフリ|spotify|スポティファイ|tver|(ティー?|テー|チー)バ|prime ?video|プライム|crunchyroll|クランチロール/iu,
	/(\d+|[一二三四五六七八九十]+)\s*(番|話|回|分|秒|倍)/u,
	/^\s*(\d+|[一二三四五六七八九十]+)[\p{P}\s]*$/u,
	// What is on, and what the agent did.
	/(これ|この|今).*(何|なに|なん[?？だで]|誰|だれ|どこ|いつ|どれ|[?？])/u,
	/何(時|分|話|番)|覚え|忘れ|黙|喋|しゃべ|お前|あんた|違う|ちゃう|そうじゃな|それじゃな/u,
	// In English.
	/\b(play|pause|stop|resume|search|open|close|next|previous|volume|mute|unmute|subtitles?|full ?screen)\b/i,
];

/**
 * Whether the words themselves show they are for the TV. While something plays, the microphone hears its
 * speech and the talk of people watching; only these turns (and what follows one) are answered then.
 * The words are Japanese ones: in other languages every turn counts.
 */
export function isRequest(transcript: string, language: string): boolean {
	if (!language.startsWith("ja")) return true;
	const text = transcript.normalize("NFKC");
	return requests.some((r) => r.test(text));
}

export type Verdict = { answer: true } | { answer: false; reason: string };

/** A name said in letters: "VIVANT", "V, I, V, A". */
const spelled = /[A-Z]{3}|([A-Z][\s\p{P}]+){2}[A-Z]\b/u;

/** `followsRequest`: the user asked for something just before, so that a spelled-out name belongs to it. */
export function judgeUtterance(transcript: string, language: string, followsRequest = false): Verdict {
	const text = transcript.trim();
	const bare = text.replace(/[\s\p{P}\p{S}]/gu, "");
	if (bare === "") return { answer: false, reason: "empty" };
	if (fillers.has(bare)) return { answer: false, reason: "filler" };
	// The script heuristics are for Japanese conversations only; other languages get the filler check alone.
	if (!language.startsWith("ja")) return { answer: true };
	if (otherScripts.test(bare)) return { answer: false, reason: "another language (likely noise)" };
	if (!japanese.test(bare)) {
		// A Japanese speaker may say an English title, but a lone foreign word is usually noise.
		const words = text.split(/\s+/).filter((w) => /\p{L}/u.test(w));
		if (words.length < 3 && !(followsRequest && spelled.test(text))) return { answer: false, reason: "no Japanese (likely noise)" };
	}
	return { answer: true };
}

const intent = /((検索|再生|表示|確認)する|直す|てみる|探す|調べる|出す|流す|選ぶ|開く|戻す|進める|止める)(から)?(ね|よ|わ)$|待って(て|ね|て ?ね|みて)?$/u;
/** An offer or an explanation: "番号を選ぶと再生するよ", "教えてくれたら探すよ". */
const conditional = /たら|なら|れば|例えば|[うくすつぬぶむる]と/u;

/** Whether the agent says what it is going to do ("検索するね", "ちょっと待って") instead of doing it. */
export function announces(words: string): boolean {
	return words.split(/[。.!！?？…\n]+/u).some((sentence) => intent.test(sentence.trim()) && !conditional.test(sentence));
}

/** Going back, as asked for in words. */
const back = /戻|もど|さっき|前の|前に|前見|見てた|観てた|違う|ちゃう|間違|(それ|これ|あれ)じゃ(な|ね)|\b(back|previous|return)\b/iu;
/** What to go back to is named. */
const thing = /さっき|前の|前に|前見|動画|番組|映画|ドラマ|曲|やつ|見てた|観てた|チャンネル|検索|YouTube|TVer|Netflix|Spotify/iu;
/** How far back within what is on. */
const amount = /(\d+|[一二三四五六七八九十]+|数|何)\s*(秒|分|時間)|一歩|ちょっと|ちょい|少し|\b(seconds?|minutes?)\b/iu;
/** A place within what is on. */
const scene = /シーン|場面|くだり|(今|さっき)の(とこ|ところ|部分)/u;

/**
 * Why the user's last words (newest first) do not ask for another video, if they do not. The model now and then
 * takes "1分戻って" for "put back what was on before", or goes back unasked; that throws away what is being watched.
 */
export function notGoingBack(recent: string[]): string | undefined {
	if (recent.length === 0) return undefined;
	const words = recent.map((w) => w.normalize("NFKC"));
	const asked = words.find((w) => back.test(w));
	if (scene.test(words[0])) return "the user wants to see a scene of what is on again; use seek with a negative position, such as -30";
	if (asked === undefined) return "the user did not ask to go back; leave what is on";
	if (!thing.test(asked) && words.some((w) => back.test(w) && amount.test(w))) {
		return "the user wants to go back in time within what is on; use seek with a negative position (without a number: -10)";
	}
	return undefined;
}

/** Words that only agree with or take note of what was said. */
const agreement = /^(そう|そうそう|そうだね|そうね|そっか|うん|うんうん|はい|ええ|ああ|オッケー|おっけー|ok|okay|なるほど|へえ|へー|いいね|了解)+$/iu;
const watch = /再生|見せ|見たい|観たい|見る|観る|見よう|流し|かけて|つけて|開い|聞きたい|聴きたい/u;

/**
 * Why the user's last words (newest first) do not ask to play something, if they do not: "そう" to search results
 * picks none of them. It may answer a question of the agent (`answered`, its last words) or go with a request to watch.
 */
export function notPicking(recent: string[], answered: string | undefined): string | undefined {
	const words = recent.map((w) => w.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, ""));
	if (words.length === 0 || !agreement.test(words[0])) return undefined;
	if (/[?？]\s*$/u.test(answered ?? "")) return undefined;
	const asked = words.find((w) => !agreement.test(w));
	if (asked !== undefined && (watch.test(asked) || !/検索|探し|調べ/u.test(asked))) return undefined;
	return "the user only agreed and chose nothing to play; leave it until they name a number or a title";
}

/** "止めて" is the pause button; ending playback takes other words (終了して, 消して, 閉じて, やめて). */
export function meansPause(words: string): boolean {
	return /止め|とめて|止まっ|止まれ|ストップ/u.test(words) && !/終|消し|消せ|閉じ|やめ|完全/u.test(words);
}

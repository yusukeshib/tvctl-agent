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
	/youtube|ユーチューブ|netflix|ネットフリックス|ネトフリ|spotify|スポティファイ|tver|ティーバー|prime ?video|プライム|crunchyroll|クランチロール/iu,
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

export function judgeUtterance(transcript: string, language: string): Verdict {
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
		if (words.length < 3) return { answer: false, reason: "no Japanese (likely noise)" };
	}
	return { answer: true };
}

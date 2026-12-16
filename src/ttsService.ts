import { requestUrl } from "obsidian";

const MAX_TTS_CHUNK_LENGTH = 200;

const BING_VOICES: Record<string, string> = {
	en: "en-US-JennyNeural",
	de: "de-DE-KatjaNeural",
	fr: "fr-FR-DeniseNeural",
	tr: "tr-TR-EmelNeural",
	ja: "ja-JP-NanamiNeural",
	zh: "zh-CN-XiaoxiaoNeural",
	fa: "fa-IR-DilaraNeural",
	es: "es-ES-ElviraNeural",
	ko: "ko-KR-SunHiNeural",
	ru: "ru-RU-SvetlanaNeural",
};

interface BingTtsCredentials {
	ig: string;
	iid: string;
	key: string;
	token: string;
}

export class TtsService {
	private playbackId = 0;
	private currentAudio: HTMLAudioElement | undefined;
	private currentObjectUrl: string | undefined;
	private resolveCurrentPlayback: (() => void) | undefined;

	async speak(text: string, language: string, provider: "google" | "bing"): Promise<void> {
		this.stop();
		if (!text.trim()) {
			return;
		}

		const playbackId = this.playbackId;
		const chunks = splitTextForTts(text);
		let audioSegments: ArrayBuffer[];
		if (provider === "bing") {
			try {
				audioSegments = await fetchBingTtsAudio(chunks, language);
			} catch {
				if (!this.isCurrentPlayback(playbackId)) {
					return;
				}
				audioSegments = await fetchGoogleTtsAudioForChunks(chunks, language, () => this.isCurrentPlayback(playbackId));
			}
		} else {
			audioSegments = await fetchGoogleTtsAudioForChunks(chunks, language, () => this.isCurrentPlayback(playbackId));
		}

		if (this.isCurrentPlayback(playbackId)) {
			await this.playAudioSegments(audioSegments, playbackId);
		}
	}

	stop(): void {
		this.playbackId++;
		const audio = this.currentAudio;
		audio?.pause();
		this.resolveCurrentPlayback?.();
		if (audio) {
			audio.src = "";
		}
		this.currentAudio = undefined;
		this.resolveCurrentPlayback = undefined;
		if (this.currentObjectUrl) {
			URL.revokeObjectURL(this.currentObjectUrl);
			this.currentObjectUrl = undefined;
		}
	}

	private async playAudioSegments(segments: ArrayBuffer[], playbackId: number): Promise<void> {
		for (const segment of segments) {
			if (!this.isCurrentPlayback(playbackId)) {
				return;
			}
			const objectUrl = URL.createObjectURL(new Blob([segment], { type: "audio/mpeg" }));
			const audio = new Audio(objectUrl);
			this.currentAudio = audio;
			this.currentObjectUrl = objectUrl;

			try {
				await new Promise<void>((resolve, reject) => {
					let settled = false;
					const finish = (error?: Error): void => {
						if (settled) {
							return;
						}
						settled = true;
						audio.removeEventListener("ended", onEnded);
						audio.removeEventListener("error", onError);
						this.resolveCurrentPlayback = undefined;
						if (error) reject(error);
						else resolve();
					};
					const onEnded = (): void => finish();
					const onError = (): void => finish(new Error("Audio playback failed."));
					audio.addEventListener("ended", onEnded, { once: true });
					audio.addEventListener("error", onError, { once: true });
					this.resolveCurrentPlayback = () => finish();
					void audio.play().catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
				});
			} finally {
				audio.pause();
				audio.src = "";
				URL.revokeObjectURL(objectUrl);
				if (this.currentAudio === audio) {
					this.currentAudio = undefined;
					this.currentObjectUrl = undefined;
				}
			}
		}
	}

	private isCurrentPlayback(playbackId: number): boolean {
		return this.playbackId === playbackId;
	}
}

export function splitTextForTts(text: string, maxLength = MAX_TTS_CHUNK_LENGTH): string[] {
	if (!text || maxLength < 1) {
		return [];
	}
	const chunks: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(start + maxLength, text.length);
		if (end < text.length) {
			let boundary = end;
			while (boundary > start + Math.floor(maxLength / 2) && !/\s/.test(text[boundary - 1])) {
				boundary--;
			}
			if (boundary > start + Math.floor(maxLength / 2)) {
				end = boundary;
			}
		}
		chunks.push(text.slice(start, end));
		start = end;
	}
	return chunks;
}

export function toTtsLanguage(language: string): string {
	const normalized = language.trim().replace(/_/g, "-");
	if (normalized.toLowerCase() === "zh-hans" || normalized.toLowerCase() === "zh-cn") {
		return "zh-CN";
	}
	return normalized.split("-")[0].toLowerCase() || "en";
}

export function guessTtsLanguage(text: string, fallback = "en"): string {
	if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(text)) {
		return "ja";
	}
	if (/[\u1100-\u11ff\uac00-\ud7af]/.test(text)) {
		return "ko";
	}
	if (/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(text)) {
		return "zh-CN";
	}
	if (/[\u0400-\u052f]/.test(text)) {
		return "ru";
	}
	if (/[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff]/.test(text)) {
		return "fa";
	}
	if (/[ğışİĞŞ]/.test(text)) {
		return "tr";
	}
	if (/[äöüßÄÖÜẞ]/.test(text)) {
		return "de";
	}
	return fallback.trim() || "en";
}

export function getBingVoice(language: string): string {
	return BING_VOICES[toTtsLanguage(language).split("-")[0]] ?? BING_VOICES.en;
}

export function buildBingSsml(text: string, language: string): string {
	const voice = getBingVoice(language);
	const locale = voice.slice(0, 5);
	return `<speak version="1.0" xml:lang="${locale}"><voice name="${voice}">${escapeXml(text)}</voice></speak>`;
}

export function buildGoogleTtsUrl(text: string, language: string): string {
	const url = new URL("https://translate.google.com/translate_tts");
	url.searchParams.set("ie", "UTF-8");
	url.searchParams.set("client", "tw-ob");
	url.searchParams.set("tl", toTtsLanguage(language));
	url.searchParams.set("q", text);
	return url.toString();
}

export async function fetchGoogleTtsAudio(text: string, language: string): Promise<ArrayBuffer> {
	const response = await requestUrl({
		url: buildGoogleTtsUrl(text, language),
		headers: { Referer: "https://translate.google.com/" },
	});
	if (response.status < 200 || response.status >= 300 || response.arrayBuffer.byteLength === 0) {
		throw new Error(`Google TTS request failed, HTTP ${response.status}.`);
	}
	return response.arrayBuffer;
}

async function fetchBingTtsAudio(chunks: string[], language: string): Promise<ArrayBuffer[]> {
	const credentials = await getBingTtsCredentials();
	const segments: ArrayBuffer[] = [];
	for (const chunk of chunks) {
		const url = new URL("https://www.bing.com/tfettts");
		url.searchParams.set("isVertical", "1");
		url.searchParams.set("IG", credentials.ig);
		url.searchParams.set("IID", credentials.iid);
		url.searchParams.set("key", credentials.key);
		const response = await requestUrl({
			url: url.toString(),
			method: "POST",
			headers: {
				Accept: "*/*",
				"X-Ms-Token": credentials.token,
				Referer: "https://www.bing.com/translator",
			},
			contentType: "application/ssml+xml",
			body: buildBingSsml(chunk, language),
		});
		if (response.status < 200 || response.status >= 300 || response.arrayBuffer.byteLength === 0) {
			throw new Error(`Bing TTS request failed, HTTP ${response.status}.`);
		}
		segments.push(response.arrayBuffer);
	}
	return segments;
}

async function getBingTtsCredentials(): Promise<BingTtsCredentials> {
	const response = await requestUrl({ url: "https://www.bing.com/translator" });
	if (response.status < 200 || response.status >= 300) {
		throw new Error(`Bing TTS credentials request failed, HTTP ${response.status}.`);
	}
	const html = response.text;
	const ig = extractMatch(html, /["']?IG["']?\s*:\s*["']([^"']+)["']/i);
	const iid = extractMatch(html, /["']?IID["']?\s*:\s*["']([^"']+)["']/i)
		?? extractMatch(html, /data-iid=["']([^"']+)["']/i);
	const abusePrevention = html.match(/params_AbusePreventionHelper\s*=\s*\[\s*(\d+)\s*,\s*["']([^"']+)["']\s*]/i);
	const key = abusePrevention?.[1] ?? extractMatch(html, /["']?key["']?\s*:\s*["']?(\d+)["']?/i);
	const token = abusePrevention?.[2] ?? extractMatch(html, /["']?token["']?\s*:\s*["']([^"']+)["']/i);
	if (!ig || !iid || !key || !token) {
		throw new Error("Could not read Bing TTS credentials.");
	}
	return { ig, iid, key, token };
}

async function fetchGoogleTtsAudioForChunks(
	chunks: string[],
	language: string,
	isCurrent: () => boolean,
): Promise<ArrayBuffer[]> {
	const segments: ArrayBuffer[] = [];
	for (const chunk of chunks) {
		if (!isCurrent()) {
			return [];
		}
		segments.push(await fetchGoogleTtsAudio(chunk, language));
	}
	return segments;
}

function extractMatch(value: string, pattern: RegExp): string | undefined {
	return value.match(pattern)?.[1];
}

function escapeXml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

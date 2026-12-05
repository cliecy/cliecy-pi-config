export interface TodoItem {
	step: number;
	text: string;
	section?: string;
	completed: boolean;
	evidence?: string;
}

export function parsePlan(source: string): TodoItem[] {
	const items: TodoItem[] = [];
	const headings: string[] = [];
	let fence = "";
	for (const line of source.split(/\r?\n/)) {
		const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (fence) {
			if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
			continue;
		}
		if (marker) {
			fence = marker;
			continue;
		}
		const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
		if (heading) {
			headings.length = heading[1].length - 1;
			headings.push(heading[2]);
			continue;
		}
		const item = /^ {0,3}(?:\d+[.)]\s+(?:\[([ xX])\]\s+)?|[-*+]\s+\[([ xX])\]\s+)(\S.*)$/.exec(line);
		if (item) items.push({
			step: items.length + 1,
			text: item[3].trim(),
			section: headings.filter(Boolean).join(" / "),
			completed: (item[1] ?? item[2])?.toLowerCase() === "x",
		});
	}
	return items;
}

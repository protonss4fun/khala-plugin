"use strict";

// Tests for the read gate's follow-up (rule 05, AAA). What is pinned: only reads of a denied file
// made AFTER its denial count, each tool result counts once, only numbers and the denied path leave,
// and nothing here can break the session's usage report.

const fs = require("fs");
const os = require("os");
const path = require("path");

const followup = require("../hooks/read-gate-followup");
const usage = require("../hooks/session-usage");

const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
const ROOT = "/repo/khala";
const at = (minute, second = 0) => `2026-12-03T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

const entry = (type, timestamp, content, extra = {}) => JSON.stringify({ type, sessionId: "s1", cwd: ROOT, timestamp, message: { content }, ...extra });
const use = (id, name, input, timestamp, extra) => entry("assistant", timestamp, [{ type: "tool_use", id, name, input }], extra);
const result = (id, content, timestamp, { error = false, ...extra } = {}) =>
    entry("user", timestamp, [{ type: "tool_result", tool_use_id: id, content, ...(error ? { is_error: true } : {}) }], extra);
const denial = (id, rel, timestamp, via = "Read") =>
    result(id, `PreToolUse:${via} hook error: Khala: ${rel} is large. Use its map instead of reading the whole file:\n\nMap of ${rel} (lines):`, timestamp, { error: true });

/** A whole read of `rel` that the gate denies at minute 1. */
const denied = (rel = "api/a.js") => [use("d1", "Read", { file_path: `${ROOT}/${rel}` }, at(1)), denial("d1", rel, at(1, 1))];

// The denied files are tiny unless a test says otherwise, so the size rule of a whole read holds.
/** The files a command prints from, without the words that are patterns or scripts in the examples. */
const files = (command, cwd = "/p") => [...followup.bashReads(command, cwd)].filter((file) => /\.(js|txt|md)$|\/docs$/.test(file));

function collect(lines, files = ["api/a.js"], sessionId = "s1", sizeOf = () => 1, sizes = Object.fromEntries(files.map((file) => [file, 1]))) {
    const collector = followup.createCollector(sessionId, { root: ROOT, files, sizes, sizeOf });
    lines.forEach((l) => collector.add(l));
    return collector.followups();
}

describe("read-gate-followup — what counts", () => {
    it("reports a denied file the agent never touched again as measured, with nothing read", () => {
        // Act
        const rows = collect(denied());

        // Assert
        expect(rows).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("adds up the ranges read after the denial, by the size of each tool result", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 10, limit: 40 }, at(2)),
            result("r1", "x".repeat(1200), at(2, 1)),
            use("r2", "Read", { file_path: `${ROOT}/api/a.js`, offset: 200, limit: 10 }, at(3)),
            result("r2", [{ type: "text", text: "y".repeat(300) }, { type: "image", source: {} }], at(3, 1)),
        ];

        // Act
        const rows = collect(lines);

        // Assert
        expect(rows).toEqual([{ path: "api/a.js", chars: 1500, reads: 2, wholeRead: false }]);
    });

    it("does not count what was read before the denial", () => {
        // Arrange
        const lines = [
            use("r0", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 5 }, at(0)),
            result("r0", "early".repeat(100), at(0, 1)),
            ...denied(),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 0, reads: 0 });
    });

    it("marks a whole read after the denial (the gate lets the repeat through)", () => {
        // Arrange
        const lines = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", "w".repeat(40000), at(2, 1))];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 40000, reads: 1, wholeRead: true }]);
    });

    it("counts a Grep on the file and a Bash command that names it, and tells a whole cat apart", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("g1", "Grep", { pattern: "record", path: `${ROOT}/api/a.js` }, at(2)),
            result("g1", "g".repeat(200), at(2, 1)),
            use("b1", "Bash", { command: "sed -n 10,20p api/a.js" }, at(3)),
            result("b1", "s".repeat(500), at(3, 1)),
            use("b2", "Bash", { command: `cat ${ROOT}/api/a.js` }, at(4)),
            result("b2", "c".repeat(9000), at(4, 1)),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 9700, reads: 3, wholeRead: true }]);
    });

    it("finds the file under any spelling of its path: ./rel, relative to the line's cwd, after a cd", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "sed -n 1,5p ./api/a.js" }, at(2)),
            result("b1", "a".repeat(10), at(2, 1)),
            use("b2", "Bash", { command: "head -20 a.js" }, at(3), { cwd: `${ROOT}/api` }),
            result("b2", "b".repeat(20), at(3, 1)),
            use("b3", "Bash", { command: "cd api && grep -n TODO a.js | head -3" }, at(4)),
            result("b3", "c".repeat(30), at(4, 1)),
            use("b4", "Bash", { command: "cd web; cat ../api/a.js" }, at(5)),
            result("b4", "d".repeat(40), at(5, 1)),
            use("b5", "Bash", { command: "wc -l < api/a.js; awk 'NR<3' <api/a.js" }, at(6)),
            result("b5", "e".repeat(50), at(6, 1)),
        ];

        // Act / Assert
        // The `cat` is not the whole command, so it counts without the whole-read mark.
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 150, reads: 5, wholeRead: false }]);
    });

    it("does not count a command that names the file without printing it", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "git add api/a.js && npm test" }, at(2)),
            result("b1", "t".repeat(9000), at(2, 1)),
            use("b2", "Bash", { command: "npx eslint api/a.js" }, at(3)),
            result("b2", "l".repeat(500), at(3, 1)),
            use("b3", "Bash", { command: "git commit -m 'fix: cat api/a.js'" }, at(4)),
            result("b3", "m".repeat(80), at(4, 1)),
            use("b4", "Bash", { command: "cat api/a.js > /tmp/copy.js; echo done" }, at(5)),
            result("b4", "done", at(5, 1)),
            use("b5", "Bash", { command: "sed -n 1,9p api/a.js" }, at(6), { cwd: `${ROOT}/web` }),
            result("b5", "another file".repeat(9), at(6, 1)),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("counts the output of a Bash read even when the command failed, but never as a whole read", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "sed -n 1,400p api/a.js && false" }, at(2)),
            result("b1", "o".repeat(9000), at(2, 1), { error: true }),
            use("b2", "Bash", { command: "cat api/a.js && false" }, at(3)),
            result("b2", "p".repeat(100), at(3, 1), { error: true }),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 9100, reads: 2, wholeRead: false }]);
        // A plain cat of the whole file is a whole read; the same result with an error is not.
        const plain = (error) => [...denied(), use("b2", "Bash", { command: "cat api/a.js" }, at(3)), result("b2", "p".repeat(100), at(3, 1), { error })];
        expect(collect(plain(false))[0].wholeRead).toBe(true);
        expect(collect(plain(true))[0]).toMatchObject({ chars: 100, reads: 1, wholeRead: false });
    });

    it("counts the file wherever it stands among the arguments, without reading the flags", () => {
        // Act / Assert: every one of these reads a.js
        expect(files("sed -n 1,5p a.js")).toEqual(["/p/a.js"]);
        expect(files("cat a.js b.js")).toEqual(["/p/a.js", "/p/b.js"]);
        expect(files("head -n 5 a.js; tail -c 100 b.js")).toEqual(["/p/a.js", "/p/b.js"]);
        expect(files("grep -n api/a.js -e foo")).toEqual(["/p/api/a.js"]);
        expect(files('grep -e"foo bar" a.js')).toEqual(["/p/a.js"]);
        expect(files('grep -e "" a.js')).toEqual(["/p/a.js"]);
        expect(files("grep -n -erequire a.js")).toEqual(["/p/a.js"]);
        expect(files("rg foo -tmake a.js")).toEqual(["/p/a.js"]);
        expect(files("awk -f prog.awk -vk=name a.js")).toEqual(["/p/a.js"]);
        expect(files("grep -r foo api/a.js")).toEqual(["/p/api/a.js"]);
        expect(files("grep --context foo a.js")).toEqual(["/p/a.js"]);
        expect(files("cat -e api/a.js")).toEqual(["/p/api/a.js"]);
        expect(files("tail -f api/a.js")).toEqual(["/p/api/a.js"]);
        expect(files('cut -f1 -d" " a.js')).toEqual(["/p/a.js"]);
        expect(files("grep -- -x a.js")).toEqual(["/p/a.js"]);
        expect(files('cat "sub/"a.js')).toEqual(["/p/sub/a.js"]);
    });

    it("splits the command into words as the shell does: escaped quotes open no string", () => {
        // Act / Assert: each of these reads a.js; the word after it is a second file
        expect(files("grep -n 'don'\\''t' a.js 'b c.md'")).toEqual(["/p/a.js", "/p/b c.md"]);
        expect(files("grep -n it\\'s a.js 'other file.md'")).toEqual(["/p/a.js", "/p/other file.md"]);
        expect(files('grep -n "class=\\"x" a.js "b c.js"')).toEqual(["/p/a.js", "/p/b c.js"]);
        expect(files('sed -n "/\\"x/p" a.js "b.js"')).toEqual(["/p/a.js", "/p/b.js"]);
        expect(files("awk -F\\\" '{print $2}' a.js \"b.js\"")).toEqual(["/p/a.js", "/p/b.js"]);
        expect(files('cut -d\\" -f2 "api/a.js"')).toEqual(["/p/api/a.js"]);
        expect(files('grep -c \\" "api/a.js"')).toEqual(["/p/api/a.js"]);
        expect(files("grep -n \\' 'api/a.js'")).toEqual(["/p/api/a.js"]);
        // An escaped space or quote is part of the word it sits in.
        expect([...followup.bashReads("cat a\\ b.js", "/p")]).toEqual(["/p/a b.js"]);
        expect([...followup.bashReads('cat "a\\"b.js"', "/p")]).toEqual(['/p/a"b.js']);
    });

    it("takes a redirect sign written with a backslash or a quote for a plain word, not a redirect", () => {
        // Act / Assert: the pattern is `>`; a.js is read
        expect(files("grep \\> a.js")).toEqual(["/p/a.js"]);
        expect(files("grep -n \\>\\> a.js")).toEqual(["/p/a.js"]);
        expect(files("grep 2\\> a.js")).toEqual(["/p/a.js"]);
        expect(files('grep -c 2">" a.js')).toEqual(["/p/a.js"]);
        expect(files("grep \\&\\> a.js")).toEqual(["/p/a.js"]);
        expect(files("grep -c \\< <a.js")).toEqual(["/p/a.js"]);
        // Written plainly it is a redirect: the output goes to a.js, nothing is read.
        expect(files("grep foo > a.js")).toEqual([]);
    });

    it("joins a line that ends with a backslash to the next, as the shell does", () => {
        // Act / Assert
        expect(files("grep -n x \\\na.js")).toEqual(["/p/a.js"]);
        expect(files("sed -n 1,5p api/a\\\n.js")).toEqual(["/p/api/a.js"]);
        expect(files("cd /p/api && \\\n  sed -n 1,5p a.js")).toEqual(["/p/api/a.js"]);
        // An apostrophe inside double quotes is text: it does not shield the continuation after it.
        expect(files('grep -n "don\'t" \\\napi/a.js --include=\'*.js\'')).toEqual(["/p/api/a.js"]);
        expect(files('rg -n "user\'s" api/a.js\\\n  -g \'!*.test.js\'')).toContain("/p/api/a.js");
        // Inside double quotes the join applies; inside single quotes the backslash is text.
        expect(files('cat "api/a\\\n.js"')).toEqual(["/p/api/a.js"]);
        expect([...followup.bashReads("cat 'api/a\\\n.js'", "/p")]).toEqual(["/p/api/a\\\n.js"]);
        // Joined with nothing in between: `5` and `a.js` become one word, which is not a.js.
        expect(files("head -n 5\\\na.js")).toEqual(["/p/5a.js"]);
        // A backslash before CR LF escapes the CR: the line break still ends the command.
        expect(files("npm test && \\\r\ngrep -n x a.js")).toEqual(["/p/a.js"]);
    });

    it("keeps the line break where the shell keeps it: after an escaped backslash, a comment or a heredoc line", () => {
        // Act / Assert: in each, the command on the next line reads a.js
        expect(files("echo a\\\\\ncat a.js")).toEqual(["/p/a.js"]);
        expect(files('echo "a\\\\\n"; grep -n foo a.js')).toEqual(["/p/a.js"]);
        expect(files("# note \\\ncat a.js")).toEqual(["/p/a.js"]);
        expect(files("cat > x <<'EOF'\nRUN a \\\nEOF\ncat a.js")).toEqual(["/p/a.js"]);
        expect(files("echo a \\\r\ncat a.js")).toEqual(["/p/a.js"]);
    });

    it("takes what follows -- for files even when it starts with a dash, and a glued redirect for one word", () => {
        // Act / Assert
        expect([...followup.bashReads("cat -- -a.js", "/p")]).toEqual(["/p/-a.js"]);
        expect([...followup.bashReads("cat -a.js", "/p")]).toEqual([]);
        expect(files("cat 2>/dev/null a.js")).toEqual(["/p/a.js"]);
        expect(files("cat 2> err.txt a.js")).toEqual(["/p/a.js"]);
    });

    it("in doubt counts the file as read: a search for its name, or the file as a pattern file", () => {
        // Act / Assert: not reads of a.js, and counted all the same (the saving comes out low, never high)
        expect(files("grep -rn a.js docs/")).toEqual(["/p/a.js", "/p/docs"]);
        expect(files("grep -f a.js other.js")).toEqual(["/p/a.js", "/p/other.js"]);
        expect(files("rg -C 2 api/a.js docs/")).toEqual(["/p/api/a.js", "/p/docs"]);
        // A value glued to its flag is part of the flag, so it is not counted.
        expect(files("grep --file=a.js other.js")).toEqual(["/p/other.js"]);
    });

    it("does not take the target of a redirect for a file the command reads", () => {
        // Act / Assert
        expect(files("npm test 2>&1 | tail -5 2> api/a.js")).toEqual([]);
        expect(files("cat a.js 2>/dev/null")).toEqual(["/p/a.js"]);
        expect(files("wc -l < a.js; awk 'NR<3' < b.js; nl <c.js")).toEqual(["/p/b.js", "/p/c.js"]);
    });

    it("marks a whole read only for one plain call of a whole-file command", () => {
        // Arrange
        const after = (command, extra = {}) =>
            collect([...denied(), use("b1", "Bash", { command, ...extra }, at(2)), result("b1", "w".repeat(40000), at(2, 1))])[0];

        // Act / Assert: the shapes that may carry the mark
        expect(after("cat api/a.js")).toMatchObject({ chars: 40000, reads: 1, wholeRead: true });
        expect(after("  cat   api/a.js  ")).toMatchObject({ wholeRead: true });
        expect(after("less api/a.js")).toMatchObject({ wholeRead: true });
        expect(after("more api/a.js")).toMatchObject({ wholeRead: true });
    });

    it("marks a whole read only when the result is about as large as the file", () => {
        // Arrange: a 40 KB file; the client cut the output of the cat at 30,000 characters
        const size = () => 40000;
        const bash = (chars) => [...denied(), use("b1", "Bash", { command: "cat api/a.js" }, at(2)), result("b1", "w".repeat(chars), at(2, 1))];
        const read = (chars) => [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", "w".repeat(chars), at(2, 1))];

        // Act / Assert
        expect(collect(bash(30000), ["api/a.js"], "s1", size)[0]).toMatchObject({ chars: 30000, wholeRead: false });
        expect(collect(bash(36000), ["api/a.js"], "s1", size)[0]).toMatchObject({ wholeRead: true });
        expect(collect(read(20000), ["api/a.js"], "s1", size)[0]).toMatchObject({ chars: 20000, wholeRead: false });
        expect(collect(read(41000), ["api/a.js"], "s1", size)[0]).toMatchObject({ wholeRead: true });
    });

    it("compares a whole read with the larger of the file's size at the denial and now", () => {
        // Arrange: a 100 KB file at the denial, split or emptied afterwards
        const cat = (chars) => [...denied(), use("b1", "Bash", { command: "cat api/a.js" }, at(2)), result("b1", "w".repeat(chars), at(2, 1))];
        const atDenial = { "api/a.js": 100000 };

        // Act / Assert
        expect(collect(cat(30000), ["api/a.js"], "s1", () => 30000, atDenial)[0].wholeRead).toBe(false);
        expect(collect(cat(200), ["api/a.js"], "s1", () => 0, atDenial)[0].wholeRead).toBe(false);
        expect(collect(cat(95000), ["api/a.js"], "s1", () => 0, atDenial)[0].wholeRead).toBe(true);
        // The file grew since the denial: the size now is what a whole read must reach.
        expect(collect(cat(95000), ["api/a.js"], "s1", () => 200000, atDenial)[0].wholeRead).toBe(false);
    });

    it("without the size at the denial, marks nothing as a whole read", () => {
        // Arrange: a gate that recorded no size, or whose write failed
        const cat = (chars) => [...denied(), use("b1", "Bash", { command: "cat api/a.js" }, at(2)), result("b1", "w".repeat(chars), at(2, 1))];

        // Act / Assert
        expect(collect(cat(37000), ["api/a.js"], "s1", () => 40000, {})[0]).toMatchObject({ chars: 37000, wholeRead: false });
        expect(collect(cat(37000), ["api/a.js"], "s1", () => 40000, null)[0].wholeRead).toBe(false);
        expect(collect(cat(37000), ["api/a.js"], "s1", () => 40000, { "api/a.js": 0 })[0].wholeRead).toBe(false);
        expect(collect(cat(37000), ["api/a.js"], "s1", () => 40000, { "api/a.js": 40000 })[0].wholeRead).toBe(true);
    });

    it("does not mark a cat that numbers the lines and was cut by the client", () => {
        // Arrange: a 33,000-byte file; `cat -n` cut at 30,000 characters delivered about half of it
        const lines = [...denied(), use("b1", "Bash", { command: "cat -n api/a.js" }, at(2)), result("b1", "w".repeat(30000), at(2, 1))];

        // Act / Assert
        expect(collect(lines, ["api/a.js"], "s1", () => 33000, { "api/a.js": 33000 })[0]).toMatchObject({ chars: 30000, wholeRead: false });
    });

    it("discounts both shapes of line number of a Read result", () => {
        // Arrange: 1,000 lines of 10 characters, numbered with an arrow or with a tab
        const body = (prefix) => Array.from({ length: 1000 }, (_, i) => `${prefix(i + 1)}${"x".repeat(10)}`).join("\n");
        const read = (text) => [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", text, at(2, 1))];
        const sized = (text, size) => collect(read(text), ["api/a.js"], "s1", () => size, { "api/a.js": size })[0].wholeRead;

        // Act / Assert: the body is 10,999 characters; the numbered text is larger than the file
        expect(sized(body((n) => `${String(n).padStart(6)}→`), 12300)).toBe(false);
        expect(sized(body((n) => `${n}\t`), 12300)).toBe(false);
        expect(sized(body((n) => `${n}\t`), 11000)).toBe(true);
    });

    it("does not trust a Read result of several lines without a line number it knows, nor the client's notices", () => {
        // Arrange
        const read = (text) => [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", text, at(2, 1))];
        const sized = (text, size) => collect(read(text), ["api/a.js"], "s1", () => size, { "api/a.js": size })[0].wholeRead;
        const unknown = Array.from({ length: 1500 }, (_, i) => `${String(i + 1).padStart(6)}|${"x".repeat(12)}`).join("\n");
        const known = Array.from({ length: 1000 }, (_, i) => `${i + 1}\t${"x".repeat(10)}`).join("\n");
        const notice = `<system-reminder>${"n".repeat(1500)}</system-reminder>`;

        // Act / Assert: an unknown numbering marks nothing, however large the result
        expect(sized(unknown, 26000)).toBe(false);
        // 10,999 characters of file are under 90% of 12,300; the notice does not make up for it
        expect(sized(`${known}\n${notice}`, 12300)).toBe(false);
        expect(sized(`${known}\n${notice}`, 11000)).toBe(true);
        // One line has no number to show and is compared as it is.
        expect(sized("x".repeat(100), 100)).toBe(true);
    });

    it("compares a Bash result as it is, lines and all, and discounts every notice of a Read", () => {
        // Arrange: a cat of several lines has no line numbers to discount
        const text = Array.from({ length: 1000 }, () => "x".repeat(10)).join("\n");
        const cat = [...denied(), use("b1", "Bash", { command: "cat api/a.js" }, at(2)), result("b1", text, at(2, 1))];
        const numbered = Array.from({ length: 1000 }, (_, i) => `${i + 1}\t${"x".repeat(10)}`).join("\n");
        const notice = (n) => `<system-reminder>${"n".repeat(n)}</system-reminder>`;
        const read = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", `${notice(800)}\n${numbered}\n${notice(800)}`, at(2, 1))];
        const size = (bytes) => [["api/a.js"], "s1", () => bytes, { "api/a.js": bytes }];

        // Act / Assert
        expect(collect(cat, ...size(11000))[0].wholeRead).toBe(true);
        // 11,001 characters of file; with one notice left in, it would pass for 90% of 13,000
        expect(collect(read, ...size(13000))[0].wholeRead).toBe(false);
        expect(collect(read, ...size(12000))[0].wholeRead).toBe(true);
    });

    it("marks a whole Read in the client's own format, numbers padded and followed by an arrow", () => {
        // Arrange: 1,000 lines of 10 characters: 10,999 characters of file
        const read = (text) => [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", text, at(2, 1))];
        const numbered = Array.from({ length: 1000 }, (_, i) => `${String(i + 1).padStart(6)}→${"x".repeat(10)}`).join("\n");

        // Act / Assert
        expect(collect(read(numbered), ["api/a.js"], "s1", () => 11000, { "api/a.js": 11000 })[0].wholeRead).toBe(true);
        expect(collect(read(numbered), ["api/a.js"], "s1", () => 13000, { "api/a.js": 13000 })[0].wholeRead).toBe(false);
    });

    it("reads a result with a notice that never closes in linear time, and keeps it as text", () => {
        // Arrange: 2 MB of opening tags without a closing one
        const text = "<system-reminder>x".repeat(120000);
        const lines = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", text, at(2, 1))];
        const started = Date.now();

        // Act
        const [row] = collect(lines, ["api/a.js"], "s1", () => text.length, { "api/a.js": text.length });

        // Assert
        expect(Date.now() - started).toBeLessThan(2000);
        expect(row).toMatchObject({ chars: text.length, reads: 1, wholeRead: true });
    });

    it("compares a Read with the file without the line numbers of its result", () => {
        // Arrange: 2000 of 2700 lines of a 35,100-byte file; with the line numbers the result has 40,000 characters
        const numbered = Array.from({ length: 2000 }, (_, i) => `${String(i + 1).padStart(6)}→${"x".repeat(12)}`).join("\n");
        const lines = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", numbered, at(2, 1))];

        // Act
        const [row] = collect(lines, ["api/a.js"], "s1", () => 35100, { "api/a.js": 35100 });

        // Assert
        expect(row.chars).toBe(numbered.length);
        expect(numbered.length).toBeGreaterThan(0.9 * 35100);
        expect(row.wholeRead).toBe(false);
    });

    it("asks the file's size only for a whole claim, and falls back on the size at the denial when it cannot be learned", () => {
        // Arrange
        const sizeOf = jest.fn(() => 0);
        const atDenial = { "api/a.js": 40000 };
        const whole = [...denied(), use("b1", "Bash", { command: "cat api/a.js" }, at(2)), result("b1", "w".repeat(40000), at(2, 1))];
        const cut = [...denied(), use("b1", "Bash", { command: "cat api/a.js" }, at(2)), result("b1", "w".repeat(30000), at(2, 1))];
        const slice = [...denied(), use("b1", "Bash", { command: "sed -n 1,5p api/a.js" }, at(2)), result("b1", "w".repeat(400), at(2, 1))];

        // Act / Assert
        expect(collect(slice, ["api/a.js"], "s1", sizeOf, atDenial)[0].wholeRead).toBe(false);
        expect(sizeOf).not.toHaveBeenCalled();
        expect(collect(whole, ["api/a.js"], "s1", sizeOf, atDenial)[0].wholeRead).toBe(true);
        expect(sizeOf).toHaveBeenCalledWith(`${ROOT}/api/a.js`);
        expect(collect(cut, ["api/a.js"], "s1", sizeOf, atDenial)[0].wholeRead).toBe(false);
    });

    it.each([
        ["another command after it", "cat api/a.js; echo done"],
        ["another command before it", "wc -l api/a.js && cat -n api/a.js"],
        ["a cat that never runs", "false && cat api/a.js; echo ok"],
        ["an alternative", "true || cat api/a.js"],
        ["an alternative hidden behind an escaped quote", 'echo "\\""; true || cat api/a.js; echo "x"'],
        ["a pipe", "cat api/a.js | grep foo"],
        ["a group sent to a pipe", "(echo hdr; cat api/a.js; echo end) | head -5"],
        ["a substitution", "x=$(echo; cat api/a.js )"],
        ["a substitution over several lines", "out=$(\n  cat api/a.js\n)"],
        ["a loop sent to a file", "for f in 1; do\n  cat api/a.js\ndone > /tmp/out"],
        ["a condition", "if false; then\n  cat api/a.js\nfi"],
        ["a function", "show(){\ncat api/a.js\n}\nshow | head -5"],
        ["braces sent to a file", "{\ncat api/a.js\n} > /tmp/x"],
        ["backticks", "echo `cat api/a.js`"],
        ["a heredoc", "cat <<'END-DOC'\ncat api/a.js\nEND-DOC"],
        ["output sent to a file", "cat api/a.js >& /dev/null"],
        ["a prefix", "sudo cat api/a.js"],
        ["an assignment", "LC_ALL=C cat api/a.js"],
        ["a comment", "cat api/a.js # the whole file"],
        ["a variable", "cat $F api/a.js"],
        ["a bat range", "bat -r 1:5 api/a.js"],
        ["a bat range glued to its flag", "bat -r1:5 api/a.js"],
        ["a bat range in a bundle", "bat -pr 1:5 api/a.js"],
        ["a bat range by its long name", "bat --line-range 1:5 api/a.js"],
        ["a less from a line on", "less +100 api/a.js"],
        ["a command that prints a slice", "sed -n 1,5p api/a.js"],
        ["a quoted path", 'cat "api/a.js"'],
        ["a path glued to a quoted piece", 'cat "sub/"../api/a.js'],
        ["a flag written with quotes", 'bat -""r 1:5 api/a.js'],
        ["a variable inside quotes", 'bat "$OPTS" api/a.js'],
        ["a flag that prints only what changed", "bat --diff api/a.js"],
        ["a short flag outside the list", "bat -d api/a.js"],
        ["a flag that prints the version", "cat --version api/a.js"],
        ["the file as the value of a flag", "bat --file-name api/a.js b.js"],
        ["two files", "cat api/a.js b.js"],
        ["a carriage return in the command", "cat api/a.js\rfoo"],
        ["a bundle of flags with a range in it", "bat -pr1:5 api/a.js"],
        ["a flag that numbers the lines", "cat -n api/a.js"],
        ["bat, whose config may colour or decorate the output", "bat api/a.js"],
        ["bat in plain style", "bat -p api/a.js"],
        ["a dash-named file after --", "cat -- api/a.js"],
        ["a path that goes up a directory", "cat x/../api/a.js"],
        ["a path that starts by going up", "cat ../khala/api/a.js"],
        ["a glob the shell may expand to another file", "cat api/[a].js"],
        ["a star", "cat api/*.js"],
        ["a question mark", "cat api/a.j?"],
        ["a tilde", "cat ~/api/a.js"],
        ["an escaped character", "cat api/a.js\\ x"],
        ["a comment sign", "cat api/a.js #x"],
        ["a variable", "cat $HOME/api/a.js"],
        ["a flag that shows invisible characters", "cat -A api/a.js"],
        ["a command that numbers the lines", "nl api/a.js"],
        ["bat with numbers", "bat -n api/a.js"],
        ["the plain flag on a command that has none", "cat -p api/a.js"],
        ["a tab between the words", "cat\tapi/a.js"],
        ["a second command glued with &&", "cat api/a.js&&pwd"],
        ["a pipe glued on", "cat api/a.js|head"],
        ["the file read from stdin", "cat <api/a.js"],
        ["a second line", "cat api/a.js\npwd"],
        ["a group", "(cat api/a.js)"],
        ["braces", "{ cat api/a.js }"],
        ["a vertical tab glued to the path", "cat api/a.js\u000bx"],
        ["a no-break space glued to the path", "cat api/a.js\u00a0x"],
        ["a second command glued on", "cat api/a.js;true"],
    ])("does not mark a whole read for %s", (_label, command) => {
        // Arrange
        const lines = [...denied(), use("b1", "Bash", { command }, at(2)), result("b1", "w".repeat(40000), at(2, 1))];

        // Act / Assert
        expect(collect(lines)[0].wholeRead).toBe(false);
    });

    it("does not mark the root file whole when the cat read a file of the same name elsewhere", () => {
        // Arrange
        const after = (command) => collect([...denied("a.js"), use("b1", "Bash", { command }, at(2)), result("b1", "w".repeat(40000), at(2, 1))], ["a.js"])[0];

        // Act / Assert
        expect(after("(cd web; cat a.js; echo); sed -n 1,3p a.js").wholeRead).toBe(false);
        expect(after("pushd web && cat a.js")).toMatchObject({ wholeRead: false });
    });

    it("does not count a command sent to the background: its result is a notice", () => {
        // Arrange
        const lines = [...denied(), use("b1", "Bash", { command: "cat api/a.js", run_in_background: true }, at(2)), result("b1", "Command running in background", at(2, 1))];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("does not read a command too long to follow, and stops following after too many cd", () => {
        // Act / Assert
        expect(files(`cat first.js; cd ${"d/".repeat(3000)}; cat a.js`)).toEqual(["/p/first.js"]);
        expect(files(`cat a.js${" ".repeat(64 * 1024)}`)).toEqual([]);
        expect(files(`cat a.js${" ".repeat(1024)}`)).toEqual(["/p/a.js"]);
        expect(files(`cat first.js; ${"cd a;".repeat(201)} cat a.js`)).toEqual(["/p/first.js"]);
        expect(files(`${"cd a; cd ..;".repeat(100)} cat a.js`)).toEqual(["/p/a.js"]);
    });

    it("never throws on a command that is not text", () => {
        // Act / Assert
        expect(files(null)).toEqual([]);
        expect(files(undefined)).toEqual([]);
        expect(files(123)).toEqual([]);
    });

    it("ends a cd made inside a subshell with the subshell, wherever it closes", () => {
        // Act / Assert
        expect(files("(cd api && ls); sed -n 1,5p api/a.js")).toEqual(["/p/api/a.js"]);
        expect(files("(cd api; cat b.js); cat c.js")).toEqual(["/p/api/b.js", "/p/c.js"]);
        expect(files("(cd web && ls) | head -5; sed -n 1,50p api/a.js")).toEqual(["/p/api/a.js"]);
        // A `$( … )` closes its own parenthesis, not the subshell, and opens none.
        expect(files("(cd api && echo $(pwd) && sed -n 1,5p a.js); cat b.js")).toEqual(["/p/api/a.js", "/p/b.js"]);
        expect(files("echo $(pwd); cd api; cat a.js")).toEqual(["/p/api/a.js"]);
        // Nested subshells return one level at a time; a quoted or escaped parenthesis is text.
        expect(files("((cd api; cat a.js); cat b.js); cat c.js")).toEqual(["/p/api/a.js", "/p/b.js", "/p/c.js"]);
        expect(files("(cd api; (cd lib; cat a.js); cat b.js); cat c.js")).toEqual(["/p/api/lib/a.js", "/p/api/b.js", "/p/c.js"]);
        expect(files("(cd api; (cd lib; cat a.js)); cat c.js")).toEqual(["/p/api/lib/a.js", "/p/c.js"]);
        // A cd inside a `$( … )` ends with it too.
        expect(files("x=$(\ncd api\nls\n)\nsed -n 1,5p a.js")).toEqual(["/p/a.js"]);
        expect(files('echo "("; cd api; cat a.js')).toEqual(["/p/api/a.js"]);
        // A parenthesis inside a string with escaped quotes is text too.
        expect(files('(cd api && grep -n "log(\\"x\\")" b.js && sed -n 1,5p a.js)')).toContain("/p/api/a.js");
        // A substitution that is only an argument of the cd does not undo it; a group of its own does.
        expect(files("cd $(pwd)/sub && sed -n 1,5p a.js")).toHaveLength(1);
        expect(files("cd $(pwd)/sub && sed -n 1,5p a.js")[0]).toMatch(/\/sub\/a\.js$/);
        expect(files("(cd api); cat a.js")).toEqual(["/p/a.js"]);
        // Inside `case … esac`, a `)` ends a pattern: it does not close the subshell around it.
        expect(files("(cd sub; case $x in a) echo;; esac; cat a.js)")).toEqual(["/p/sub/a.js"]);
        expect(files("(cd sub; case $x in a) echo;; esac; cat a.js); cat b.js")).toEqual(["/p/sub/a.js", "/p/b.js"]);
        // The `)` after `esac` is outside the case again: it closes the subshell.
        expect(files("(cd sub; case x in x) :;; esac); sed -n 1,5p a.js")).toEqual(["/p/a.js"]);
        // A case behind a keyword is a case too; the word `case` as an argument is not one.
        expect(files("(cd sub; for i in 1; do case $i in 1) echo;; esac; done; head -50 f.js)")).toEqual(["/p/sub/f.js"]);
        expect(files("(cd sub; grep case notes.txt); cat b.js")).toEqual(["/p/sub/notes.txt", "/p/b.js"]);
        expect(files("(cd sub; echo esac); cat b.js")).toEqual(["/p/b.js"]);
        // A subshell that starts with the case: the pattern's `)` does not close it, the last one does.
        expect(files("(case $x in a) echo;; esac; cd web); sed -n 1,5p api/a.js")).toEqual(["/p/api/a.js"]);
        // A case over several segments stays open until its esac, and `esac` inside a word does not end it.
        expect(files("(cd sub; case x in a) echo 1;; b) echo 2;; esac; cat a.js)")).toEqual(["/p/sub/a.js"]);
        expect(files("(cd sub; case x in a) ./esac.sh;; b) echo 2;; esac; cat a.js)")).toEqual(["/p/sub/a.js"]);
        // The usual spelling, with the word in quotes.
        expect(files('(cd sub; case "$x" in a) echo;; esac; sed -n 1,5p ../a.js)')).toEqual(["/p/a.js"]);
        expect(files('(cd sub; case "$x" in a) echo;; esac; sed -n 1,5p a.js); cat b.js')).toEqual(["/p/sub/a.js", "/p/b.js"]);
        // `case x in` as plain words of another command opens no case.
        expect(files("cd api; echo case x in y; (cd lib; ls); cat a.js")).toEqual(["/p/api/a.js"]);
        expect(files('(cd api; echo ")"; cat a.js); cat b.js')).toEqual(["/p/api/a.js", "/p/b.js"]);
        expect(files("(cd api; grep foo\\( a.js); cat b.js")).toEqual(["/p/api/a.js", "/p/b.js"]);
    });

    it("does not count a Bash read the person refused or interrupted", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "sed -n 1,9p api/a.js" }, at(2)),
            result("b1", "The user doesn't want to proceed with this tool use. The tool use was rejected.", at(2, 1), { error: true }),
            use("b2", "Bash", { command: "sed -n 1,9p api/a.js" }, at(3)),
            result("b2", "[Request interrupted by user for tool use]", at(3, 1), { error: true }),
            use("b3", "Bash", { command: "sed -n 1,9p api/a.js" }, at(4)),
            result("b3", "Permission to use Bash with command sed has been denied.", at(4, 1), { error: true }),
            use("b4", "Bash", { command: "sed -n 1,9p api/a.js" }, at(5)),
            result("b4", "Cancelled: parallel tool call Bash(false) errored", at(5, 1), { error: true }),
            use("b5", "Bash", { command: "sed -n 1,9p api/a.js" }, at(6)),
            result("b5", "<tool_use_error>Permission for this command was denied by a built-in safety check.</tool_use_error>", at(6, 1), { error: true }),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 0, reads: 0 });
    });

    it("counts a failed read whose real output merely contains those words", () => {
        // Arrange
        const output = `1\tconst NEVER_RAN = /The user doesn't want to proceed/;\n${"x".repeat(3000)}`;
        const lines = [...denied(), use("b1", "Bash", { command: "sed -n 40,60p api/a.js && false" }, at(2)), result("b1", output, at(2, 1), { error: true })];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: output.length, reads: 1 });
    });

    it("goes on after a line whose working directory is not text", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "sed -n 1,9p api/a.js" }, at(2), { cwd: 5 }),
            result("b1", "x".repeat(30), at(2, 1)),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 5, limit: 5 }, at(3)),
            result("r1", "y".repeat(40), at(3, 1)),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 70, reads: 2 });
    });

    it("leaves out a path longer than the server takes, so the others still go", () => {
        // Arrange
        const long = `${"d/".repeat(600)}a.js`;
        const lines = [...denied(), use("d9", "Read", { file_path: `${ROOT}/${long}` }, at(1, 5)), denial("d9", long, at(1, 6))];

        // Act / Assert
        expect(collect(lines, ["api/a.js", long]).map((row) => row.path)).toEqual(["api/a.js"]);
    });

    it("does not count a Bash read that another hook blocked: nothing ran", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "cat api/a.js" }, at(2)),
            result("b1", "PreToolUse:Bash hook error: blocked by policy", at(2, 1), { error: true }),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("still finds the gate's denial of a command sent to the background, and counts what came after", () => {
        // Arrange
        const lines = [
            use("d1", "Bash", { command: "cat api/a.js", run_in_background: true }, at(1)),
            denial("d1", "api/a.js", at(1, 1), "Bash"),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 5, limit: 5 }, at(2)),
            result("r1", "y".repeat(40), at(2, 1)),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 40, reads: 1, wholeRead: false }]);
    });

    it("sees the command behind assignments, prefixes and a subshell, and a quoted > as a pattern", () => {
        // Act / Assert
        expect(files("LC_ALL=C grep foo big.js")).toEqual(["/p/big.js"]);
        expect(files("timeout 5 cat big.js")).toEqual(["/p/big.js"]);
        expect(files("sudo env A=1 head -3 big.js")).toEqual(["/p/big.js"]);
        expect(files("(cd api && cat big.js)")).toEqual(["/p/api/big.js"]);
        expect(files('grep -n ">" big.js')).toEqual(["/p/big.js"]);
        expect(files("grep '>=' big.js")).toEqual(["/p/big.js"]);
        expect(files("sed -i s/a/b/ big.js; sed -ni 1p big.js; sed --in-place=.bak s/a/b/ big.js")).toEqual([]);
    });

    it("takes a Read from line 1 without a limit as a whole read, as the gate does", () => {
        // Arrange
        const whole = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1 }, at(2)), result("r1", "w".repeat(40000), at(2, 1))];
        const tail = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 300 }, at(2)), result("r1", "w".repeat(400), at(2, 1))];

        // Act / Assert
        expect(collect(whole)[0].wholeRead).toBe(true);
        expect(collect(tail)[0].wholeRead).toBe(false);
    });

    it("does not take an error that only quotes the gate's text for a denial", () => {
        // Arrange: a failed grep over a log that holds the gate's message for api/a.js
        const lines = [
            use("x1", "Bash", { command: "grep -n Khala /tmp/hook.log && false" }, at(1)),
            result("x1", "PreToolUse:Read hook error: Khala: api/a.js is large. Use its map", at(1, 1), { error: true }),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2)),
            result("r1", "x".repeat(10), at(2, 1)),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([]);
    });

    it("bashReads follows cd, skips output sent to a file and ignores commands that print nothing", () => {
        // Act / Assert
        expect(files("cd lib && cat x.js | wc -l; tail -5 ../y.js")).toEqual(["/p/lib/x.js", "/p/y.js"]);
        expect(files("cat a.js > out.txt")).toEqual([]);
        expect(files("cat a.js 2> /dev/null")).toContain("/p/a.js");
        expect(files("git add a.js; rm a.js; echo a.js")).toEqual([]);
        expect(files("")).toEqual([]);
    });

    it("does not take another file whose name only contains the denied one", () => {
        // Arrange
        const lines = [
            ...denied("a.js"),
            use("b1", "Bash", { command: "cat data.js lib/a.js a.json" }, at(2)),
            result("b1", "other".repeat(100), at(2, 1)),
            use("r1", "Read", { file_path: `${ROOT}/lib/a.js` }, at(3)),
            result("r1", "other".repeat(100), at(3, 1)),
        ];

        // Act / Assert
        expect(collect(lines, ["a.js"])).toEqual([{ path: "a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("splits one Bash result between the denied files the command names", () => {
        // Arrange
        const lines = [
            ...denied("api/a.js"),
            use("d2", "Read", { file_path: `${ROOT}/api/b.js` }, at(1, 2)),
            denial("d2", "api/b.js", at(1, 3)),
            use("b1", "Bash", { command: "grep -n TODO api/a.js api/b.js" }, at(2)),
            result("b1", "t".repeat(101), at(2, 1)),
        ];

        // Act
        const rows = collect(lines, ["api/a.js", "api/b.js"]);

        // Assert
        expect(rows).toEqual([
            { path: "api/a.js", chars: 51, reads: 1, wholeRead: false },
            { path: "api/b.js", chars: 51, reads: 1, wholeRead: false },
        ]);
    });

    it("skips a read that failed, and counts a repeated tool result once", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2)),
            result("r1", "File does not exist", at(2, 1), { error: true }),
            use("r2", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(3)),
            result("r2", "ok".repeat(50), at(3, 1)),
            result("r2", "ok".repeat(50), at(3, 2)),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 100, reads: 1 });
    });

    it("leaves out a file whose denial is not in the transcript: unmeasured is not 'read nothing'", () => {
        // Arrange
        const lines = [use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2)), result("r1", "x".repeat(10), at(2, 1))];

        // Act / Assert
        expect(collect(lines)).toEqual([]);
    });

    it("recognises a denial of a Bash whole read too, and only for the file the call targeted", () => {
        // Arrange
        const lines = [
            use("d1", "Bash", { command: "cat api/a.js" }, at(1)),
            denial("d1", "api/a.js", at(1, 1), "Bash"),
            // A whole read of another file whose denial text names api/abc.js: not that call's file.
            use("x1", "Read", { file_path: `${ROOT}/api/ab.js` }, at(1, 2)),
            denial("x1", "api/abc.js", at(1, 3)),
        ];

        // Act / Assert
        expect(collect(lines, ["api/a.js", "api/ab.js", "api/abc.js"]).map((row) => row.path)).toEqual(["api/a.js"]);
    });

    it("skips the lines a resumed session copied from the earlier one, and lines that are not turns", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2), { sessionId: "earlier" }),
            result("r1", "x".repeat(10), at(2, 1), { sessionId: "earlier" }),
            use("r2", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(3)),
            result("r2", "y".repeat(10), at(3, 1), { type: "api-request-blob" }),
            `{"type":"api-request-blob","sessionId":"s1","timestamp":"${at(4)}","message":{"content":[{"type":"tool_result","tool_use_id":"r2","content":"blob"}]}}`,
            "not json with \"tool_result\"",
            "",
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 0, reads: 0 });
    });

    it("resolves a relative Read path against the line's working directory", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("r1", "Read", { file_path: "a.js", offset: 1, limit: 2 }, at(2), { cwd: `${ROOT}/api` }),
            result("r1", "z".repeat(70), at(2, 1)),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 70, reads: 1 });
    });

    it("never carries any text of the transcript", () => {
        // Arrange
        const lines = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2)), result("r1", "SECRET FILE CONTENT", at(2, 1))];

        // Act
        const rows = collect(lines);

        // Assert
        expect(JSON.stringify(rows)).not.toContain("SECRET");
        expect(Object.keys(rows[0]).sort()).toEqual(["chars", "path", "reads", "wholeRead"]);
    });

    it("resultChars reads a string, the text parts of a list, and nothing else", () => {
        // Act / Assert
        expect(followup.resultChars("abc")).toBe(3);
        expect(followup.resultChars([{ type: "text", text: "ab" }, null, { type: "image" }, { text: 5 }])).toBe(2);
        expect(followup.resultChars(undefined)).toBe(0);
        expect(followup.resultChars({ text: "abc" })).toBe(0);
    });
});

describe("read-gate-followup — reading the session's files", () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-followup-"));
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("leaves a subagent's reads out unless the gate acts on subagents", async () => {
        // Arrange
        const main = path.join(dir, "s1.jsonl");
        fs.writeFileSync(main, `${denied().join("\n")}\n`);
        fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
        fs.writeFileSync(
            path.join(dir, "s1", "subagents", "agent-1.jsonl"),
            [use("a1", "Read", { file_path: `${ROOT}/api/a.js` }, at(5)), result("a1", "whole".repeat(10), at(5, 1))].join("\n")
        );

        // Act
        const rows = await followup.followupsOf(main, "s1", { root: ROOT, files: ["api/a.js"] });

        // Assert
        expect(rows).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("with the gate on for subagents, counts their reads of the denied file by when they happened", async () => {
        // Arrange
        const main = path.join(dir, "s1.jsonl");
        fs.writeFileSync(main, `${denied().join("\n")}\n`);
        fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
        fs.writeFileSync(
            path.join(dir, "s1", "subagents", "agent-1.jsonl"),
            [
                use("a0", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(0)),
                result("a0", "before".repeat(10), at(0, 1)),
                use("a1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(5)),
                result("a1", "after".repeat(10), at(5, 1)),
            ].join("\n")
        );

        // Act
        const rows = await followup.followupsOf(main, "s1", { root: ROOT, files: ["api/a.js"], subagents: true });

        // Assert
        expect(rows).toEqual([{ path: "api/a.js", chars: 50, reads: 1, wholeRead: false }]);
    });

    it("learns the size of the real file, and takes the size at the denial when given", async () => {
        // Arrange: a real file of 1,000 bytes in a real project root; the cat delivered it all
        const main = path.join(dir, "s1.jsonl");
        fs.mkdirSync(path.join(dir, "api"));
        fs.writeFileSync(path.join(dir, "api", "a.js"), "x".repeat(1000));
        const real = (line) => JSON.stringify({ ...JSON.parse(line), cwd: dir });
        const lines = [
            real(use("d1", "Read", { file_path: path.join(dir, "api", "a.js") }, at(1))),
            real(denial("d1", "api/a.js", at(1, 1))),
            real(use("b1", "Bash", { command: "cat api/a.js" }, at(2))),
            real(result("b1", "x".repeat(1000), at(2, 1))),
        ];
        fs.writeFileSync(main, lines.join("\n"));

        // Act
        const known = await followup.followupsOf(main, "s1", { root: dir, files: ["api/a.js"], sizes: { "api/a.js": 1000 } });
        const larger = await followup.followupsOf(main, "s1", { root: dir, files: ["api/a.js"], sizes: { "api/a.js": 50000 } });
        const injected = await followup.followupsOf(main, "s1", { root: dir, files: ["api/a.js"], sizes: { "api/a.js": 1000 } }, { sizeOf: () => 50000 });

        // Assert
        expect(known[0]).toMatchObject({ chars: 1000, wholeRead: true });
        expect(larger[0].wholeRead).toBe(false);
        expect(injected[0].wholeRead).toBe(false);
    });

    it("answers no rows without denied files, without touching the transcript", async () => {
        // Arrange
        const fsImpl = { readdirSync: jest.fn(), createReadStream: jest.fn() };

        // Act / Assert
        expect(await followup.followupsOf("/t/s1.jsonl", "s1", { root: ROOT, files: [] }, { fs: fsImpl })).toEqual([]);
        expect(fsImpl.createReadStream).not.toHaveBeenCalled();
    });

    it("answers no rows for a transcript that does not exist", async () => {
        // Act / Assert
        expect(await followup.followupsOf(path.join(dir, "missing.jsonl"), "s1", { root: ROOT, files: ["api/a.js"] })).toEqual([]);
    });
});

describe("session-usage — the read gate's follow-up report", () => {
    const raw = JSON.stringify({ hook_event_name: "SessionEnd", session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: ROOT });
    const buckets = [{ date: "2026-12-03", model: "claude-opus-5-5", inputTokens: 2, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 9, outputTokens: 4, requests: 1 }];
    const rows = [{ path: "api/a.js", chars: 1500, reads: 2, wholeRead: false }];
    const base = () => ({
        readUsage: jest.fn(async () => ({ buckets: buckets, branches: null })),
        postUsage: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 1 })),
        deniedFiles: jest.fn(() => ["api/a.js"]),
        deniedSizes: jest.fn(() => ({ "api/a.js": 40000 })),
        followupsOf: jest.fn(async () => rows),
        postFollowups: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 7 })),
        audit: jest.fn(),
    });
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("measures the files the gate denied in the session, sends them and writes one audit line", async () => {
        // Arrange
        const deps = base();

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.deniedFiles).toHaveBeenCalledWith("s1");
        expect(deps.deniedSizes).toHaveBeenCalledWith("s1");
        expect(deps.followupsOf).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { root: ROOT, files: ["api/a.js"], sizes: { "api/a.js": 40000 }, subagents: false });
        expect(deps.postFollowups).toHaveBeenCalledWith({ url: "http://localhost:5001", apiKey: "p4f_live_x", projectId: "khala", sessionId: "s1", followups: rows });
        expect(deps.audit).toHaveBeenCalledWith({ hook: "read-gate", step: "followup", session: "s1", project: "khala", outcome: "recorded", status: 200, ms: 7, count: 1 });
        expect(deps.postUsage).toHaveBeenCalledTimes(1);
    });

    it("counts the subagents' transcripts when the gate is on for subagents", async () => {
        // Arrange
        const deps = base();

        // Act
        await usage.report(raw, { ...ENV, KHALA_READ_GATE_SUBAGENTS: "1" }, deps);

        // Assert
        expect(deps.followupsOf.mock.calls[0][2].subagents).toBe(true);
    });

    it("reads the denied files from the gate's own list for the session when none is injected", async () => {
        // Arrange: the list as the gate writes it (tests/setup-env.js points HOME at a scratch directory)
        const sessionSeen = require("../hooks/session-seen");
        const { SEEN_KIND } = require("../hooks/read-gate");
        const session = `followup-real-${process.pid}`;
        const { SIZES_KIND } = require("../hooks/read-gate");
        expect(sessionSeen.markSeen(session, SEEN_KIND, "api/a.js")).toBe(true);
        expect(sessionSeen.markSeen(session, SIZES_KIND, "41234:api/a.js")).toBe(true);
        expect(sessionSeen.markSeen(session, SIZES_KIND, "not-a-size:b.js")).toBe(true);
        expect(sessionSeen.markSeen(session, SIZES_KIND, "300:api/a.js")).toBe(true);
        const deps = { ...base(), deniedFiles: undefined, deniedSizes: undefined };
        const event = JSON.stringify({ hook_event_name: "SessionEnd", session_id: session, transcript_path: "/t/x.jsonl", cwd: ROOT });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.followupsOf).toHaveBeenCalledWith("/t/x.jsonl", session, { root: ROOT, files: ["api/a.js"], sizes: { "api/a.js": 41234 }, subagents: false });
        fs.rmSync(sessionSeen.seenPath(session, SEEN_KIND), { force: true });
        fs.rmSync(sessionSeen.seenPath(session, SIZES_KIND), { force: true });
    });

    it("sends nothing and writes no line for a session without a denial", async () => {
        // Arrange
        const deps = { ...base(), deniedFiles: jest.fn(() => []) };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.followupsOf).not.toHaveBeenCalled();
        expect(deps.postFollowups).not.toHaveBeenCalled();
        expect(deps.audit.mock.calls.map(([line]) => line.step)).toEqual(["report"]);
    });

    it("sends nothing when no denial of the list is in the transcript", async () => {
        // Arrange
        const deps = { ...base(), followupsOf: jest.fn(async () => []) };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.postFollowups).not.toHaveBeenCalled();
    });

    it("still reports the follow-ups when the session has no usage yet, or the usage report throws", async () => {
        // Arrange
        const empty = { ...base(), readUsage: jest.fn(async () => ({ buckets: [], branches: null })) };
        const broken = { ...base(), readUsage: jest.fn(async () => { throw new Error("unreadable"); }) };

        // Act
        await usage.report(raw, ENV, empty);
        await usage.report(raw, ENV, broken);

        // Assert
        expect(empty.postFollowups).toHaveBeenCalledTimes(1);
        expect(broken.postFollowups).toHaveBeenCalledTimes(1);
    });

    it("never throws when measuring fails, and the usage report still went", async () => {
        // Arrange
        const deps = { ...base(), followupsOf: jest.fn(async () => { throw new Error("boom"); }) };

        // Act / Assert
        await expect(usage.report(raw, ENV, deps)).resolves.toBeUndefined();
        expect(deps.postUsage).toHaveBeenCalledTimes(1);
        expect(deps.postFollowups).not.toHaveBeenCalled();
    });

    it("sends more files than one report takes in several reports, and says in the trail when one fails", async () => {
        // Arrange
        const many = Array.from({ length: 250 }, (_, i) => ({ ...rows[0], path: `f${i}.js` }));
        const deps = {
            ...base(),
            followupsOf: jest.fn(async () => many),
            postFollowups: jest.fn().mockResolvedValueOnce({ outcome: "recorded", status: 200, ms: 1 }).mockResolvedValueOnce({ outcome: "rejected", status: 429, ms: 1 }),
        };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.postFollowups.mock.calls.map(([body]) => body.followups.length)).toEqual([100, 100]);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "read-gate", step: "followup", outcome: "rejected", status: 429, count: 100 }));
    });

    it("postFollowups posts only the rows, with the hook headers, and answers what the server said", async () => {
        // Arrange
        global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));

        // Act
        const answer = await usage.postFollowups({ url: "http://localhost:5001/", apiKey: "p4f_live_x", projectId: "khala", sessionId: "s1", followups: rows });

        // Assert
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe("http://localhost:5001/metrics/read-gate/followups");
        expect(options.method).toBe("POST");
        expect(JSON.parse(options.body)).toEqual({ projectId: "khala", sessionId: "s1", followups: rows });
        expect(options.headers["content-type"]).toBe("application/json");
        expect(JSON.stringify(options.headers)).toContain("p4f_live_x");
        expect(answer).toMatchObject({ outcome: "recorded", status: 200 });
    });

    it("postFollowups answers rejected with the status, and failed with the error class, instead of throwing", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 403 }).mockRejectedValueOnce(new TypeError("fetch failed"));

        // Act
        const rejected = await usage.postFollowups({ url: "http://x", apiKey: "k", projectId: "p", sessionId: "s", followups: rows });
        const failed = await usage.postFollowups({ url: "http://x", apiKey: "k", projectId: "p", sessionId: "s", followups: rows });

        // Assert
        expect(rejected).toMatchObject({ outcome: "rejected", status: 403 });
        expect(failed.outcome).toBe("failed");
        expect(typeof failed.reason).toBe("string");
    });
});

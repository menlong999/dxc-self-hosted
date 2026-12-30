import { describe, expect, it } from "vitest";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function section(markdown, headingPrefix, nextHeadingLevel = "##") {
  const heading = markdown.split("\n").find((line) => line.startsWith(headingPrefix));
  expect(heading, `missing section: ${headingPrefix}`).toBeDefined();
  const start = markdown.indexOf(`${heading}\n`);
  const bodyStart = start + heading.length + 1;
  const end = markdown.indexOf(`\n${nextHeadingLevel} `, bodyStart);
  return markdown.slice(bodyStart, end === -1 ? undefined : end);
}

function ruleTitles(markdown) {
  return [...section(markdown, "## 抽象规则").matchAll(/^### (.+)$/gmu)].map((match) =>
    match[1].trim(),
  );
}

function caseRows(markdown) {
  const caseSection = section(markdown, "## 真实案例", "##");
  const rows = caseSection
    .split("\n")
    .filter((line) => /^\|.+\|$/u.test(line))
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    )
    .filter((cells) => cells.length === 4 && !cells.every((cell) => /^-+$/u.test(cell)));
  return rows.slice(1);
}

function assertCasesImplementAbstractRules(markdown, caseSpecificTerms) {
  const rules = ruleTitles(markdown);
  const rows = caseRows(markdown);

  expect(new Set(rules).size).toBe(rules.length);
  expect(rows.length).toBeGreaterThanOrEqual(rules.length);
  expect(new Set(rows.map(([rule]) => rule))).toEqual(new Set(rules));

  for (const [rule, initialProblem, finalApproach, transferableDecision] of rows) {
    expect(rules).toContain(rule);
    expect(initialProblem.length).toBeGreaterThan(12);
    expect(finalApproach.length).toBeGreaterThan(12);
    expect(transferableDecision.length).toBeGreaterThan(12);
    for (const term of caseSpecificTerms) {
      expect(transferableDecision, `${rule} leaked case term: ${term}`).not.toContain(term);
    }
  }

  const abstractRules = section(markdown, "## 抽象规则");
  for (const term of caseSpecificTerms) {
    expect(abstractRules, `abstract rules leaked case term: ${term}`).not.toContain(term);
  }
}

async function assertLocalMarkdownLinksResolve(relativePath) {
  const absolutePath = path.join(repositoryRoot, relativePath);
  const markdown = await readFile(absolutePath, "utf8");
  for (const match of markdown.matchAll(/\[[^\]]+\]\(([^)]+\.md)\)/gu)) {
    await expect(
      access(path.resolve(path.dirname(absolutePath), match[1])),
    ).resolves.toBeUndefined();
  }
}

describe("DxC semantic writing methods", () => {
  it("routes conditional method references without turning every article into the case", async () => {
    const articleSkill = await readFile(
      path.join(repositoryRoot, "skills/dxc-article-write/SKILL.md"),
      "utf8",
    );
    const titleSkill = await readFile(
      path.join(repositoryRoot, "skills/dxc-title-write/SKILL.md"),
      "utf8",
    );

    expect(articleSkill).toMatch(/涉及.+时，再阅读\[[^\]]+\]\(references\/[^)]+\.md\)/u);
    expect(titleSkill).toMatch(/依赖.+时，再阅读\[[^\]]+\]\(references\/[^)]+\.md\)/u);
    await assertLocalMarkdownLinksResolve("skills/dxc-article-write/SKILL.md");
    await assertLocalMarkdownLinksResolve("skills/dxc-title-write/SKILL.md");
  });

  it("keeps article cases subordinate to reusable cognition rules", async () => {
    const methods = await readFile(
      path.join(repositoryRoot, "skills/dxc-article-write/references/reader-cognition-method.md"),
      "utf8",
    );
    assertCasesImplementAbstractRules(methods, [
      "红杉",
      "主权 AI",
      "Engram",
      "Harvey",
      "Neo-Lab",
      "Manus",
      "Genspark",
      "LiblibAI",
      "RAG",
    ]);
  });

  it("keeps the chosen title as a bounded case rather than a universal template", async () => {
    const methods = await readFile(
      path.join(repositoryRoot, "skills/dxc-title-write/references/hot-topic-title-case.md"),
      "utf8",
    );
    assertCasesImplementAbstractRules(methods, ["红杉", "主权 AI", "Sovereign AI"]);

    const abstractRules = section(methods, "## 抽象规则");
    const caseStudy = section(methods, "## 真实案例");
    expect(abstractRules).not.toContain("红杉资本最近谈的主权 AI，到底要拥有什么？");
    expect(caseStudy).toContain("红杉资本最近谈的主权 AI，到底要拥有什么？");
    expect(methods).toMatch(/不是.+通用模板/u);
  });
});

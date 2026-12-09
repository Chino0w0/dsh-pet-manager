/**
 * Skills 加载器单元测试：验证内置三套 Skill 加载、用户覆盖优先级、frontmatter 解析与防路径穿越。
 * @module dsh-pet/src/manager/skills/loader.test
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createSkillLoader, defaultBuiltinSkillsDir, listSkills, loadSkill, parseSkillMarkdown } from './loader.ts';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-skills-loader-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('manager/skills/loader', () => {
  it('内置 Skills 加载：能扫描到三套内置管家 Skill 且与仓库 .agents/skills 保持一致', () => {
    const emptyUserDir = createTempDir();
    const summaries = listSkills({ userDir: emptyUserDir });
    const names = summaries.map((item) => item.name);

    assert.deepEqual(names, ['pc-cleanup', 'pc-file-organizer', 'pc-system-manager']);
    for (const name of names) {
      const loaded = loadSkill(name, { userDir: emptyUserDir });
      assert.ok(loaded);
      assert.equal(loaded.source, 'builtin');
      assert.equal(loaded.overridesBuiltin, false);
      assert.ok(loaded.description.length > 10);
      assert.ok(loaded.whenToUse.length > 10);
      assert.ok(loaded.body.includes('# '));

      // 验证包内 assets/skills 与仓库根 .agents/skills 同步一致。
      const repoAgentsSkillPath = resolve(
        dirname(defaultBuiltinSkillsDir()),
        '..',
        '..',
        '.agents',
        'skills',
        name,
        'SKILL.md',
      );
      const repoContent = readFileSync(repoAgentsSkillPath, 'utf8');
      assert.equal(loaded.rawContent, repoContent);
    }
  });

  it('用户覆盖目录：同名 Skill 优先返回用户版本并标记 overridesBuiltin，且支持新增自定义 Skill', () => {
    const root = createTempDir();
    const builtinDir = join(root, 'builtin');
    const userDir = join(root, 'user');

    mkdirSync(join(builtinDir, 'pc-cleanup'), { recursive: true });
    writeFileSync(
      join(builtinDir, 'pc-cleanup', 'SKILL.md'),
      '---\nname: pc-cleanup\ndescription: "内置清理"\n---\n内置正文',
      'utf8',
    );

    mkdirSync(join(userDir, 'pc-cleanup'), { recursive: true });
    writeFileSync(
      join(userDir, 'pc-cleanup', 'SKILL.md'),
      '---\nname: pc-cleanup\ndescription: "用户定制清理"\n---\n用户覆盖正文',
      'utf8',
    );

    mkdirSync(join(userDir, 'my-custom-skill'), { recursive: true });
    writeFileSync(
      join(userDir, 'my-custom-skill', 'SKILL.md'),
      '---\nname: my-custom-skill\ndescription: "仅用户存在"\n---\n自定义正文',
      'utf8',
    );

    const loader = createSkillLoader({ builtinDir, userDir });
    const list = loader.listSkills();
    assert.deepEqual(
      list.map((item) => ({ name: item.name, source: item.source, overridesBuiltin: item.overridesBuiltin })),
      [
        { name: 'my-custom-skill', source: 'user', overridesBuiltin: false },
        { name: 'pc-cleanup', source: 'user', overridesBuiltin: true },
      ],
    );

    const overridden = loader.loadSkill('pc-cleanup');
    assert.ok(overridden);
    assert.equal(overridden.source, 'user');
    assert.equal(overridden.overridesBuiltin, true);
    assert.equal(overridden.description, '用户定制清理');
    assert.equal(overridden.body, '用户覆盖正文');
  });

  it('安全防穿越与 frontmatter 解析：拦截非法 Skill 名称，兼容 CRLF 与无 frontmatter 文本', () => {
    const emptyUserDir = createTempDir();
    for (const invalid of ['', '../package.json', 'pc-cleanup/../../secret', 'a\\b', '.hidden', 'UPPER_CASE']) {
      assert.equal(loadSkill(invalid, { userDir: emptyUserDir }), undefined);
    }

    const crlf = parseSkillMarkdown(
      '---\r\nname: demo\r\ndescription: "引号 \\"测试\\""\r\nwhenToUse: \'触发条件\'\r\n---\r\n# 标题\r\n正文',
      'fallback',
    );
    assert.equal(crlf.name, 'demo');
    assert.equal(crlf.description, '引号 "测试"');
    assert.equal(crlf.whenToUse, '触发条件');
    assert.equal(crlf.body, '# 标题\n正文');

    const plain = parseSkillMarkdown('# 纯正文内容', 'plain-skill');
    assert.equal(plain.name, 'plain-skill');
    assert.equal(plain.description, '');
    assert.equal(plain.body, '# 纯正文内容');
  });
});

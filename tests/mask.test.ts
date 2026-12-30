import { describe, expect, it } from "vitest";
import { maskSecrets, MAX_TEXT, REMOVED } from "../src/mask.js";

// Every value here is made up. S is the part that must not survive.
const S = "Zq7mXw2Lp9Rt";

describe("maskSecrets removes", () => {
  it.each([
    // variables
    `HF_TOKEN=${S} python train.py`,
    `MY_API_KEY="${S}" npm run dev`,
    `PGPASSWORD=${S} psql -h db`,
    `export DB_PASS='${S} with spaces'`,
    `PASSWORD=a\\ b${S}`,
    `PASSWORD="a"'b'${S}`,
    `PASSWORD=$(echo ${S})`,
    `bash -c "PGPASSWORD=${S} psql"`,
    `bash -c "PGPASSWORD='x ${S}' psql"`,
    `SENTRY_DSN=https://${S}@o1.ingest.sentry.io/2`,
    `STUFF=x9${S}k3Jd8sQ run`,
    `os.environ["API_KEY"] = "${S}"`,
    `password = ${S}`,
    `password: ${S}`,
    `PASS\u200bWORD=${S}`,
    // flags
    `tool --password ${S}`,
    `tool --password=${S}`,
    `tool --api-key '${S}' --verbose`,
    `tool -token ${S}`,
    `tool --password -${S}`,
    `curl -u user:${S} https://x.dev`,
    `curl -uuser:${S} https://x.dev`,
    `curl --user "user:${S}" https://x.dev`,
    `mysql -uroot -p${S} db`,
    `mysql -u root -p'${S}' db`,
    `sshpass -p ${S} ssh host`,
    `docker login -u me -p ${S} ghcr.io`,
    `redis-cli -h x -a ${S}`,
    `zip -r -P ${S} out.zip dir`,
    `7z a -p${S} out.7z dir`,
    `openssl rsa -passin pass:${S} -in k`,
    `htpasswd -bc file bob ${S}`,
    `gh secret set NAME --body ${S}`,
    `aws configure set aws_secret_access_key ${S}`,
    `npm config set //registry.npmjs.org/:_authToken ${S}`,
    `echo ${S} | docker login --password-stdin`,
    `echo ${S} | sudo -S ls`,
    `gh auth login --with-token <<< ${S}`,
    // headers and bodies
    `curl -H "Authorization: Bearer ${S}" https://x.dev`,
    `curl -H 'Authorization: Token token=${S}' https://x.dev`,
    `curl -H "Authorization: Digest a=1, b=${S}" https://x.dev`,
    `curl -H "X-Api-Key: ${S}" https://x.dev`,
    `curl -H "Cookie: a=1; sid=${S}" https://x.dev`,
    `curl -d '{"password": "${S}"}' https://x.dev`,
    `curl -d '{"password": "a \\" ${S}"}' https://x.dev`,
    `curl -d "{\\"password\\": \\"a ${S}\\"}" https://x.dev`,
    `{"credentials": {"value": "${S}"}}`,
    `<password>${S}</password>`,
    // URLs
    `postgres://user:${S}@db.internal/app`,
    `postgres://user:a/${S}@db.internal/app`,
    `git clone https://${S}@github.com/a/b`,
    `postgres://user:12345/${S}@db.internal/app`,
    `curl "https://b.s3.amazonaws.com/f?X-Amz-Signature=${S}&X-Amz-Date=1"`,
    `https://app.dev/cb#access_token=${S}`,
    `https://hooks.slack.com/services/T0/B0/${S}`,
    `mongosh admin:${S}@db.internal`,
    // prose
    `my password is ${S}, please use it`,
    `the token ${S} works`,
    `пароль: ${S}`,
    `пароль ${S}`,
    // key files
    `-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n${S}\n-----END OPENSSH PRIVATE KEY-----`,
    `-----BEGIN RSA PRIVATE KEY----- abc ${S}`,
  ])("the secret in %j", (text) => {
    const masked = maskSecrets(text);
    expect(masked).not.toContain(S);
    expect(masked).toContain(REMOVED);
  });

  it.each([
    "sk-ant-api03-abcdefgh_ijkl", "sk-proj-abcdefghijkl", "ghp_abcdefghijklmnopqrst", "github_pat_11ABCDEFG0abcdefghijkl", "glpat-abcdefghijklmnop",
    "xoxb-123456789012-abcdefghijkl", "AKIAIOSFODNN7EXAMPLE", "AIzaSyA-abcdefghijklmnopqrstuvwxyz12345", "sk_live_abcdefghijkl1234", "whsec_abcdefghijkl1234",
    "hf_abcdefghijklMNOP", "npm_abcdefghijklMNOP1234", "ahd_abcdefghijkl1234", "sb_secret_abcdefghijkl1234", "pypi-AgEIcHlwaS5vcmc", "SG.abcdefghijkl.mnopqrstuvwx",
    "eyJhbGciOi.eyJzdWIiOi.abcdefgh", "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw", "ya29.a0AfH6SMBabcdef", "dckr_pat_abcdefghijkl123", "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318",
  ])("%s on its own", (key) => {
    expect(maskSecrets(`run it with ${key} now`)).toBe(`run it with ${REMOVED} now`);
  });

  it("planted random keys, wherever they stand (seeded)", () => {
    let seed = 42;
    const next = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % 65536 % n;
    const word = (alphabet: string, length: number) => Array.from({ length }, () => alphabet[next(alphabet.length)]).join("");
    const base62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const around = [(k: string) => k, (k: string) => `see ${k}.`, (k: string) => `run(${k})`, (k: string) => `cat "${k}" | x`, (k: string) => `a,${k},b`, (k: string) => `x\n${k}\ny`];
    let missed = 0;
    for (let i = 0; i < 3000; i++) {
      const key = word(i % 3 === 0 ? `${base62}-_` : i % 3 === 1 ? base62 : `${base62}+/`, 28 + next(30));
      if (maskSecrets(around[i % around.length](key)).includes(key)) missed++;
    }
    // Nothing tells a random string from a name for certain; one in a thousand is the measured miss.
    expect(missed).toBeLessThanOrEqual(6);
  });
});

describe("maskSecrets keeps", () => {
  it.each([
    "python train.py --config configs/rn.yaml --lr 3e-4",
    "SEED=3 CUDA_VISIBLE_DEVICES=0,1 PYTHONPATH=src/lib NODE_ENV=test python -m pytest tests/test_reward.py::test_norm -x",
    "git show 3af849b5 && git log --author Bob --oneline",
    "cat /home/me/projects/deep/reward_normalization/experiments/2026-12-24T10-02-11/run-41/log.txt",
    "src/auth.ts:45 and tests/tracker/token-store.test.ts:12",
    "vim src/keyboard.ts tokenizer.json monkeypatch.py",
    "--max-tokens=4096 num_tokens=12 tokenizer=bert-base",
    "docker run -u 1000:1000 -p 8080:80 node:24",
    "ssh -p 22 host; mkdir -p a/b; cp -p x y",
    "git push -u origin feature/reward-norm",
    "git clone git@github.com:AlexKay28/ahood.git",
    "http://localhost:3000/@vite/client",
    "curl https://www.ahood.dev/docs/cli",
    "echo $TOKEN; echo \"${API_KEY}\"; tool --token $TOKEN",
    "Baseline is run 41. Clipping did not help. Next: per-batch std.",
    "find out why the reward collapses after step 20k",
    "the token expired and the password is wrong",
    "id 6f1c2b7a-1d3e-4f5a-8b9c-0d1e2f3a4b5c",
    "TransformerBlock2LayerNorm resnet50 gpt-4o-mini-2024-07-18 claude-opus-5-6",
    "auth: false, token: null",
    "tool --token-limit 5 --max-token-count 7 --key-size 2048",
    "grep -rn password src/ lib/a.ts && rg token ./packages/x1",
    "postgres://localhost:5432/app",
    "npm_config_cache hf_hub_download",
    "Обучение падает после шага 20k, смотри configs/rn.yaml",
  ])("%j as it is", (text) => {
    expect(maskSecrets(text)).toBe(text);
  });

  it("the first eight characters of a commit id or a checksum", () => {
    expect(maskSecrets("git show 3af849b5c1d2e3f405162738495a6b7c8d9e0f1a")).toBe("git show 3af849b5");
  });
});

describe("maskSecrets", () => {
  it("changes nothing more the second time", () => {
    for (const text of [`A_TOKEN=${S} x`, `curl -u a:${S} "https://u:${S}@h/p?q=${S}"`, `{"password": "${S}"}`, `Cookie: ${S}`, `my password is ${S}`, `echo ${S} | docker login --password-stdin`]) {
      const once = maskSecrets(text);
      expect(maskSecrets(once)).toBe(once);
    }
  });

  // 1 MB of each, as a hook would get it: a hook has five seconds for everything.
  it.each([
    "a.", "a-", "a+", "a_", "a/", "a:", "a@", "a=", "A=", "A1=", "a b", "a1B2-", "-", "--a ", "://", "a://", "a://b@", "x:y@", "\"", "\\", "'", "(", "[", "{", "$(", "TOKEN=$(", "TOKEN={", "TOKEN='",
    "password=", "password ", "password: ", "key: ", "bearer ", "Cookie: ", "<password>", "echo ", "echo a|", "sudo -a", "mysql ", "mysql -u ", "docker login ", "sshpass -a ", "htpasswd -b", "zip ", "redis-cli ",
    "eyJ", "eyJa.", "SG.", "sk-", "sk_a_", "hf_", "npm-", "ghp_", "xoxb-", "123456789:", "-----BEGIN ", "-----BEGIN PRIVATE KEY-----", "hooks.slack.com/services/", "-u a:", "set ", "<<<", " ", "\n", "\t", "\u200b", "п", "пароль ",
  ])("masks 1 MB of %j repeated in well under a hook's time", (shape) => {
    const text = shape.repeat(Math.ceil(1_000_000 / shape.length));
    const started = performance.now();
    maskSecrets(text);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("looks at the first part of a very long text only, and leaves the rest and the word at the cut away", () => {
    const secret = `ghp_${S}${S}`;
    for (const shift of [0, 1, 5, 12, 20, 30]) {
      const masked = maskSecrets(`${"word ".repeat(MAX_TEXT / 5 - 6)}${"x".repeat(shift)} ${secret} ${"tail ".repeat(1000)}${secret}`);
      for (let i = 0; i + 6 <= S.length; i++) expect(masked).not.toContain(S.slice(i, i + 6));
      expect(masked.length).toBeLessThanOrEqual(MAX_TEXT + REMOVED.length);
      expect(masked.startsWith("word word")).toBe(true);
    }
    expect(maskSecrets("Zq7m".repeat(MAX_TEXT))).toBe(REMOVED); // one endless word: nothing of it is known to be harmless
    expect(maskSecrets("word ".repeat(100))).toBe("word ".repeat(100));
  });
});

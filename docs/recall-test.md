# Is recall worth building? The owner's test

Recall (AlexKay28/ahood#2133) would keep what you asked, ran and concluded, so that an agent can find it later. Before
any of that is captured, this test answers one question: does it beat an agent that searches the transcripts itself?

It runs on your machine and uploads nothing itself. In step 3 your agent reads what it finds, so that text goes to the
agent's model provider, as in any session.

## 1. Write ten questions first

Do this before you see any output, in one project you have worked in for more than a month.

- Seven with an answer you know. Three of them older than a week.
- Three about things you never tried in this project.
- Ask as you would ask a colleague: "why did we drop gradient clipping?", not the exact words of the old session.
- Next to each, write the answer, and roughly when it happened.

Do this in a file outside the project, so that no agent finds it.

## 2. Without a model

```
npm run build
node scripts/recall-test.mjs convert ~/path/to/project ~/recall-out
node scripts/recall-test.mjs search ~/recall-out "why did we drop gradient clipping"
node scripts/recall-test.mjs show ~/recall-out <turn id>
```

`convert` reads only this project's transcripts (and those of its worktrees), makes a new private folder and prints
counts. Look through a few of its files: if you find a secret, note its form and stop. That is a result too.

Search each question once, in your own words.

**Pass:** the right turn is in the first three for at least 5 of the 7, and all 3 untried topics give "No good match".
If it does not pass, stop here.

## 3. With an agent, two arms

Each question gets two fresh sessions in the project, one per arm. Take turns with which arm goes first.

- **A, what you have today:** "Answer from our earlier sessions: <question>. The transcripts are in
  `~/.claude/projects/`, in the folders named after this project. Say so if we never did this."
- **B, the same plus recall:** the text of A, and: "You can also run
  `node <this repo>/scripts/recall-test.mjs search ~/recall-out "<words>"` and `show`."

Write down for each session:

| Question | Arm | Correct? | Wrong claims | Tool calls | Tokens (`/usage` or `/context`) |
|---|---|---|---|---|---|

"Correct" for an untried topic means the agent says it was never done.

## 4. Continue or stop

**Continue** if B, without more wrong claims than A,

- answers at least 2 more questions correctly, or
- answers as many with at most half the tokens.

**Stop** otherwise. If the two are equal, searching the transcripts on request is enough, and no second copy of your text
should be kept. Ten questions screen an idea; they do not prove it.

## 5. Clean up

```
node scripts/recall-test.mjs --delete ~/recall-out
```

## What is known already

On a made-up project of 12 turns, 20 questions with an answer and 12 untried topics, the search found 19 and stayed
silent on 12. Counting the words of the question, with the rule "at least half of them, and two", did exactly the same.
So nothing yet shows that the ranking is worth more than plain word matching; this test may.

## What the test cannot show

- A transcript has no file hashes and no commit of that time, so results say "not known whether its files changed"; a
  deleted file is still reported.
- Claude Code deletes transcripts after 30 days by default. Recall would keep 90, and that advantage is not measured here.
- Worktrees that were outside the project folder and are gone now are not found.
- The search knows no synonyms. "NaN divergence" does not find "the reward collapses"; an agent can try other words.

/** The text of --help. */

export const HELP = `Ty-agent

Usage: npm start -- [options]

  --dir <path>      project directory (default: where you are)
  --model <id>      model to use (see /model)
  -p, --print <text> do one task, then exit (add --yolo to let it change things)
  --no-telemetry    do not record usage numbers
  -c, --continue    continue the latest session
  -r, --resume <id> continue a given session
  --yolo            run tools without asking
  --proof           agree success checks first and report the evidence
  --no-sandbox      let commands write anywhere and read secrets
  --compact-at <n>  summarize the chat once it reaches n tokens
  -h, --help        show this help

In the chat, type / to see the commands. @path attaches a file. !command runs a
command and shows Ty the output; !!command keeps the output to yourself.
Ctrl+C stops the current reply; at the prompt it exits.`

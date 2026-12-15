// Task-file fallback for AI CLIs that cannot load commands from the project folder (or
// only after the user trusts it): every task is a file in `.striptease/agent-tasks/`, and
// the app hands the CLI one line that names the file. One line survives the quoting of
// every shell and typing into a running TUI (no newline that would submit early).
import type { TaskCall } from '../../../shared/backend-api';
import type { ProjectFile } from '../project-files';
import { RULES, TASKS, renderRefs } from '../tasks';

const DIR = '.striptease/agent-tasks';
const fileRef = (id: string) => `${DIR}/${id}.md`;

const HOW_TO = `
## Tasks from the app

The app hands you tasks as one line: "Do the task in ${DIR}/<task>.md", sometimes with
arguments. Read that file and follow it; \`$ARGUMENTS\` in it stands for the arguments
(empty when there are none). Reading the files in \`${DIR}/\` is fine; never change them.
`;

/** The rules file and one file per task. */
export function taskFiles(rulesPath: string): ProjectFile[] {
  const files: ProjectFile[] = [{ kind: 'text', path: rulesPath, content: renderRefs(RULES, fileRef) + HOW_TO }];
  for (const t of TASKS) {
    const hint = t.argumentHint ? `Arguments: ${t.argumentHint}\n\n` : '';
    const content = `# ${t.description}\n\n${hint}${renderRefs(t.body, fileRef)}`;
    files.push({ kind: 'text', path: fileRef(t.id), content });
  }
  return files;
}

/** `Do the task in .striptease/agent-tasks/<task>.md. Arguments: "A" "B"` */
export function taskLine(call: TaskCall): string {
  const args = (call.args ?? []).map((a) => `"${a.replace(/\s+/g, ' ')}"`);
  return `Do the task in ${fileRef(call.task)}.` + (args.length ? ` Arguments: ${args.join(' ')}` : '');
}

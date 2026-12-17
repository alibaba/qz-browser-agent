import { parseArgs } from "node:util";
import { QzError } from "./client.mjs";
import { browserName } from "./browser-registry.mjs";
import { COMMANDS, DRIVE_SESSION_REQUIRED, commandOptions } from "./commands.mjs";

function invalid(message) {
  throw new QzError("INVALID_ARGUMENTS", message, {
    hint: "Run qz --help, or npm run qz -- --help, to check the command and its arguments.",
  });
}

function requireDriveSession(command, options) {
  if (!String(options.session || "").trim()) invalid(`qz ${command} requires --session <id>. ${DRIVE_SESSION_REQUIRED}`);
}

function helpTopic(parts) {
  if (parts.length === 0) return undefined;
  if (!Object.hasOwn(COMMANDS, parts[0]) || parts[0] === "help") invalid(`Unknown help topic: ${parts.join(" ")}. Use qz --help.`);
  if (parts.length === 1) return parts[0];
  invalid("Use qz help COMMAND.");
}

const argumentOptions = {
  session: { type: "string", short: "s" }, timeout: { type: "string" },
  title: { type: "string", short: "t" }, client: { type: "string", short: "c" },
  "wait-id": { type: "string" }, format: { type: "string" }, query: { type: "string" },
  start: { type: "string" }, limit: { type: "string" }, scope: { type: "string" }, filename: { type: "string" },
  parent: { type: "string" }, port: { type: "string" }, name: { type: "string" },
  wait: { type: "boolean" }, stream: { type: "boolean" }, steer: { type: "boolean" },
  json: { type: "boolean" }, plain: { type: "boolean" }, "no-color": { type: "boolean" },
  lang: { type: "string" }, profile: { type: "string" }, args: { type: "string" },
  keep: { type: "string", multiple: true },
  help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
};

/** Identify the command for syntax-error presentation while consuming option values normally. */
export function commandNameFromArgs(argv) {
  return parseArgs({ args: argv, allowPositionals: true, strict: false, options: argumentOptions }).positionals[0] || "help";
}

/** Parse syntax only. A prompt or args value of "-" is read from stdin by the caller. */
export function parseCommand(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options: argumentOptions });
  } catch (error) { invalid(error.message); }

  const options = { ...parsed.values };
  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== "option" || token.value === undefined) continue;
    const name = token.name;
    if (seen.has(name) && !argumentOptions[name].multiple) invalid(`Provide --${name} only once.`);
    seen.add(name);
  }
  if (options.json && options.plain) invalid("Choose --json or --plain.");
  if (options.version) {
    if (parsed.positionals.length || Object.keys(options).some(name => !["version", "json", "plain", "no-color"].includes(name))) {
      invalid("Use qz --version or qz -v without a command.");
    }
    return { command: "version", options };
  }

  const [originalCommand = "help", ...words] = parsed.positionals;
  if (!Object.hasOwn(COMMANDS, originalCommand)) invalid(`Unknown command: ${originalCommand}. Use qz --help.`);
  const allowed = new Set(commandOptions(originalCommand, words[0]));
  for (const name of Object.keys(options)) {
    if (!allowed.has(name)) invalid(`--${name} is not available for qz ${originalCommand}.`);
  }
  const timeoutSeconds = options.timeout === undefined ? originalCommand === "connect" ? 30 : 180 : Number(options.timeout);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 3600) invalid("--timeout must be greater than 0 and at most 3600 seconds.");
  for (const name of ["session", "client", "wait-id", "parent"]) {
    if (options[name] !== undefined && !options[name].trim()) invalid(`--${name} requires a non-empty ID.`);
  }
  if (options.keep !== undefined) {
    options.keep = options.keep.map(value => value.trim());
    if (options.keep.some(value => !value)) invalid("--keep requires a non-empty tabRef.");
  }
  if (options.name !== undefined) {
    try { options.name = browserName(options.name); } catch (error) { invalid(error.message); }
  }
  if (options.client !== undefined && options.name !== undefined) {
    invalid("Use --client to select an existing browser, or --name to name a new profile.");
  }
  if (options.port !== undefined) {
    const port = Number(options.port);
    if (!options.port.trim() || !Number.isInteger(port) || port < 1 || port > 65535) invalid("--port must be an integer from 1 to 65535.");
    options.port = port;
  }
  if (options.filename !== undefined && !options.filename.trim()) invalid("--filename requires a non-empty name.");
  if (options.scope !== undefined && !["all", "global", "site", "resident"].includes(options.scope)) invalid("--scope must be all, global, site, or resident.");
  if (options.profile !== undefined && !["full", "drive"].includes(options.profile)) invalid("--profile must be full or drive.");
  if (options.lang !== undefined && !options.lang.trim()) invalid("--lang requires a value.");
  if (options.client !== undefined) {
    options["client-id"] = options.client;
    delete options.client;
  }
  for (const name of ["start", "limit"]) {
    if (options[name] === undefined) continue;
    const value = Number(options[name]);
    if (!options[name].trim() || !Number.isSafeInteger(value) || value < (name === "start" ? 0 : 1) || (name === "limit" && value > 1000000)) {
      invalid(name === "start" ? "--start must be a non-negative integer." : "--limit must be an integer from 1 to 1000000.");
    }
    options[name] = value;
  }

  if (originalCommand === "help") return { command: "help", helpTopic: helpTopic(words), options, timeoutSeconds };
  if (options.help) {
    const parts = originalCommand === "tasks" && words[0] ? [originalCommand, words[0]] : [originalCommand];
    return { command: "help", helpTopic: helpTopic(parts), options, timeoutSeconds };
  }

  let command = originalCommand, action, id;
  if (command === "connect") {
    if (words.length !== 1 || words[0] !== "uri") invalid("Use qz connect uri to print a browser connection URL.");
    action = "uri";
  } else if (command === "browsers") {
    action = words[0] || "list";
    if (action === "list" ? words.length > 1 : action !== "forget" || words.length !== 2 || !words[1].trim()) invalid("Use qz browsers [list], or qz browsers forget NAME|UUID.");
    id = words[1];
  } else if (command === "send") {
    id = words[0]; options.prompt = words.slice(1).join(" ");
    if (!id?.trim() || !options.prompt.trim()) invalid('Use qz send TASK_ID "MESSAGE".');
  } else if (command === "data" || command === "images" || command === "skills") {
    action = words[0] || "list";
    const actions = Object.keys(COMMANDS[command].actions);
    const count = action === "list" || action === "tools" ? (words.length === 0 ? 0 : 1) : action === "read" ? 3 : 2;
    if (!actions.includes(action) || words.length !== count || words.some(word => !word.trim())) {
      invalid(`Use qz ${command} ${actions.join("|")}${command === "skills" ? " NAME" : command === "data" ? " TABLE" : " COLLECTION"}.`);
    }
    id = words[1];
    if (command === "skills" && action === "read") { options.path = words[2]; options.start ??= 0; options.limit ??= 20000; }
    if (command === "data" && action === "export") {
      options.format ??= "xlsx";
      if (!["csv", "xlsx"].includes(options.format)) invalid("--format must be csv or xlsx.");
    }
  } else if (command === "settings") {
    action = words[0] || "get";
    if (action === "get") {
      if (words.length > 2 || (words.length === 2 && !words[1].trim())) invalid("Use qz settings get [KEY].");
      id = words[1];
    } else if (action === "set") {
      if (words.length < 2 || words.length > 3 || !words[1].trim()) invalid("Use qz settings set KEY VALUE, or qz settings set JSON|-. ");
      if (words.length === 3) { id = words[1]; options.value = words[2]; }
      else options.args = words[1];
    } else {
      if (words.length !== 1 || !action.trim()) invalid("Use qz settings [get] [KEY], or qz settings set KEY VALUE.");
      id = action; action = "get";
    }
  } else if (command === "automations") {
    action = words[0] || "list";
    if (action === "list" ? words.length > 1 : action !== "run" || words.length !== 2 || !words[1].trim()) invalid("Use qz automations [list], or qz automations run ID.");
    id = words[1];
  } else if (command === "create") {
    options.prompt = words.join(" ");
    if (!options.prompt.trim()) invalid('Provide a prompt, for example: qz create "Summarize the current page."');
    command = "tasks"; action = "create";
  } else if (command === "show" || command === "cancel" || command === "delete") {
    if (words.length !== 1 || !words[0].trim()) invalid(`Use qz ${command} TASK_ID.`);
    action = command === "show" ? "get" : command === "cancel" ? "stop" : "delete";
    command = "tasks"; id = words[0];
  } else if (["approve", "reject", "watch", "submit"].includes(command)) {
    const count = command === "submit" ? 2 : 1;
    if (words.length !== count || words.some(word => !word.trim())) invalid(`Use qz ${command} TASK_ID${command === "submit" ? " JSON" : ""}.`);
    id = words[0];
    if (command === "submit") options.args = words[1];
    if (command === "watch") options.wait = true;
  } else if (command === "script") {
    if (words.length > 1) invalid("Use qz script --session ID [FILE|-] [--args JSON].");
    requireDriveSession("script", options);
    options.file = words[0] ?? "-";
    if (options.args !== undefined) {
      try { options.args = JSON.parse(options.args); } catch { invalid("--args must be valid JSON."); }
    }
  } else if (command === "session") {
    action = words[0] || "";
    const count = ["create", "list"].includes(action) ? 1 : 2;
    if (!Object.hasOwn(COMMANDS.session.actions, action) || words.length !== count || words.some(word => !word.trim())) {
      invalid("Use qz session create --title TITLE, qz session list, qz session show ID, qz session cancel ID, or qz session delete ID.");
    }
    if (action === "create" && !String(options.title || "").trim()) invalid("qz session create requires --title TITLE. Choose a readable task title.");
    id = words[1];
  } else if (command === "skill") {
    if (words.length) invalid("Use qz skill.");
  } else if (command === "tasks") {
    if (words.length) invalid("Use qz tasks to list tasks, qz create PROMPT, qz show ID, qz cancel ID, or qz delete ID.");
    action = "list";
  } else if (words.length) {
    invalid(`Use qz ${command} without additional arguments.`);
  }
  if (options.stream) options.wait = true;
  const waitTimeoutSeconds = options.wait && options.timeout !== undefined ? timeoutSeconds : null;
  return { command, action, id, options, timeoutSeconds, waitTimeoutSeconds };
}

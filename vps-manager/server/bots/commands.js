// What can be typed in a bot's console. Each command becomes one fixed program call with checked arguments, never a
// shell line, so the console can't be used to run anything else on the VPS. Installing or removing packages runs code
// from the internet, so only owners can do it.
import path from "node:path";
import { HttpError, resolveIn } from "./util.js";

// pip runs as python.exe, so version specifiers are safe; npm runs through npm.cmd, where < > ^ & | mean something.
const PIP_ARG = /^[A-Za-z0-9][A-Za-z0-9._+\-=<>!~,[\]]{0,120}$/;
const NPM_ARG = /^@?[A-Za-z0-9][A-Za-z0-9._\-/@~]{0,120}$/;

const pythonOf = (bot) => bot.python || bot.subscriptions?.python || "python";

/** The console's commands for this bot, for its help text and suggestions. level: who may run it. */
export function commandsFor(bot) {
  const list = [
    { usage: "help", description: "List the commands", level: "viewer" },
    { usage: "clear", description: "Clear the console", level: "viewer" },
    { usage: "status", description: "What's running right now", level: "viewer" },
  ];
  const actions = Object.keys(bot.actions || {});
  if (actions.includes("start")) list.push({ usage: "start", description: `Start ${bot.name}`, level: "admin" });
  if (actions.includes("stop")) list.push({ usage: "stop", description: `Stop ${bot.name}`, level: "admin" });
  if (actions.includes("restart")) list.push({ usage: "restart", description: `Restart ${bot.name}`, level: "admin" });
  if (bot.git) {
    const restarts = bot.restartAfterUpdate !== false && actions.includes("restart");
    list.push({ usage: "update", description: `Pull the latest code from GitHub${restarts ? " and restart" : ""}`, level: "admin" });
  }
  if (bot.language === "python") {
    list.push(
      { usage: "pip install -r requirements.txt", description: "Install the packages the bot needs", level: "admin" },
      { usage: "pip install <package>", description: "Install or upgrade packages (-U to upgrade)", level: "owner" },
      { usage: "pip uninstall <package>", description: "Remove packages", level: "owner" },
      { usage: "pip list", description: "Installed packages (--outdated for ones with updates)", level: "admin" },
      { usage: "pip show <package>", description: "Details of a package", level: "admin" },
      { usage: "pip freeze", description: "Installed packages as requirements.txt lines", level: "admin" },
      { usage: "pip check", description: "Look for broken dependencies", level: "admin" },
      { usage: "python --version", description: "Python version", level: "admin" },
    );
  }
  if (bot.language === "node") {
    list.push(
      { usage: "npm install", description: "Install the packages in package.json", level: "admin" },
      { usage: "npm ci", description: "Clean install from package-lock.json", level: "admin" },
      { usage: "npm install <package>", description: "Add packages", level: "owner" },
      { usage: "npm uninstall <package>", description: "Remove packages", level: "owner" },
      { usage: "npm ls", description: "Installed packages", level: "admin" },
      { usage: "npm outdated", description: "Packages with updates", level: "admin" },
      { usage: "node --version", description: "Node.js version", level: "admin" },
    );
  }
  if (bot.git) {
    list.push(
      { usage: "git status", description: "Branch and changed files", level: "admin" },
      { usage: "git log", description: "The last 20 commits", level: "admin" },
      { usage: "git diff", description: "Files changed on the VPS", level: "admin" },
      { usage: "git fetch", description: "Check GitHub for new commits", level: "admin" },
    );
  }
  return list;
}

function bad(message) {
  throw new HttpError(400, message);
}

function checkArgs(list, re) {
  for (const a of list) if (!re.test(a)) bad(`"${a}" isn't allowed here`);
}

/**
 * Turns a typed command into { program, args, cwd, level, okCodes?, git?, timeout? }. Throws a 400 with a short
 * explanation for anything else. Panel commands (help, start, ...) are handled by the panel, not here.
 */
export function parseCommand(bot, text, { gitExe, gitDir }) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) bad("type a command (help lists them)");
  if (words.length > 30) bad("that's too many arguments");
  const [cmd, sub, ...rest] = words;
  const language = bot.language;

  if (cmd === "pip" || cmd === "pip3") {
    if (language !== "python") bad(`${bot.name} isn't a Python bot`);
    const run = (args, level, extra = {}) => ({ program: pythonOf(bot), args: ["-m", "pip", ...args], cwd: bot.path, level, ...extra });
    const flags = ["--disable-pip-version-check", "--no-input"];
    switch (sub) {
      case "install": {
        if (rest[0] === "-r") {
          if (rest.length !== 2) bad("use: pip install -r requirements.txt");
          const file = rest[1];
          const full = path.resolve(resolveIn(bot.path, file));
          if (!/\.txt$/i.test(file) || !full.toLowerCase().startsWith(path.resolve(bot.path).toLowerCase() + path.sep)) {
            bad("the requirements file has to be a .txt file in the bot's folder");
          }
          return run(["install", ...flags, "-r", full], "admin", { timeout: 900 });
        }
        let upgrade = false;
        const packages = rest.filter((a) => (a === "-U" || a === "--upgrade" ? ((upgrade = true), false) : true));
        if (!packages.length) bad("use: pip install <package> (or pip install -r requirements.txt)");
        checkArgs(packages, PIP_ARG);
        return run(["install", ...flags, ...(upgrade ? ["--upgrade"] : []), ...packages], "owner", { timeout: 900 });
      }
      case "uninstall": {
        const packages = rest.filter((a) => a !== "-y" && a !== "--yes");
        if (!packages.length) bad("use: pip uninstall <package>");
        checkArgs(packages, PIP_ARG);
        return run(["uninstall", ...flags, "-y", ...packages], "owner");
      }
      case "list": {
        const outdated = rest.length === 1 && (rest[0] === "--outdated" || rest[0] === "-o");
        if (rest.length && !outdated) bad("use: pip list or pip list --outdated");
        return run(["list", ...flags, ...(outdated ? ["--outdated"] : [])], "admin");
      }
      case "show":
        if (!rest.length) bad("use: pip show <package>");
        checkArgs(rest, PIP_ARG);
        return run(["show", ...flags, ...rest], "admin");
      case "freeze":
      case "check":
        if (rest.length) bad(`use: pip ${sub}`);
        return run([sub, ...flags], "admin");
      default:
        bad("pip can do: install, uninstall, list, show, freeze, check");
    }
  }

  if (cmd === "python" || cmd === "py") {
    if (language !== "python") bad(`${bot.name} isn't a Python bot`);
    if ((sub === "--version" || sub === "-V") && !rest.length) return { program: pythonOf(bot), args: ["--version"], cwd: bot.path, level: "admin" };
    bad("only python --version can run here (use pip for packages)");
  }

  if (cmd === "npm") {
    if (language !== "node") bad(`${bot.name} isn't a Node.js bot`);
    const run = (args, level, extra = {}) => ({ program: "npm", args, cwd: bot.path, level, ...extra });
    const quiet = ["--no-audit", "--no-fund"];
    switch (sub) {
      case "install":
      case "i":
        if (!rest.length) return run(["install", ...quiet], "admin", { timeout: 900 });
        checkArgs(rest, NPM_ARG);
        return run(["install", ...quiet, ...rest], "owner", { timeout: 900 });
      case "ci":
        if (rest.length) bad("use: npm ci");
        return run(["ci", ...quiet], "admin", { timeout: 900 });
      case "uninstall":
      case "remove":
        if (!rest.length) bad("use: npm uninstall <package>");
        checkArgs(rest, NPM_ARG);
        return run(["uninstall", ...quiet, ...rest], "owner");
      case "ls":
      case "list":
        return run(["ls", "--depth=0"], "admin", { okCodes: [0, 1] });
      case "outdated":
        return run(["outdated"], "admin", { okCodes: [0, 1] }); // 1 = there are updates
      default:
        bad("npm can do: install, ci, uninstall, ls, outdated");
    }
  }

  if (cmd === "node") {
    if (language !== "node") bad(`${bot.name} isn't a Node.js bot`);
    if ((sub === "--version" || sub === "-v") && !rest.length) return { program: "node", args: ["--version"], cwd: bot.path, level: "admin" };
    bad("only node --version can run here (use npm for packages)");
  }

  if (cmd === "git") {
    if (!bot.git || !gitDir) bad(`${bot.name} isn't set up for git`);
    if (rest.length) bad(`use: git ${sub || "status"}`);
    const args = {
      status: ["status", "--short", "--branch"],
      log: ["log", "--oneline", "--decorate", "-n", "20"],
      diff: ["diff", "--stat"],
      fetch: ["fetch", "--prune"],
    }[sub || "status"];
    if (!args) bad("git can do: status, log, diff, fetch");
    return { program: gitExe, args: ["-C", gitDir, ...args], cwd: bot.path, level: "admin", git: true };
  }

  bad(`unknown command "${cmd}". Type help to see what you can run.`);
}

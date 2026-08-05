import { parseCommand } from "../src/commands.js";
import { looksRelevant } from "../src/ai/parser.js";

console.log(JSON.stringify(parseCommand("/add 500 lunch @Ravi @Anu")));
console.log(JSON.stringify(parseCommand("/paid Ravi 300")));
console.log(JSON.stringify(parseCommand("/balance goa trip")));
console.log(looksRelevant("paid 1200 for dinner", false), looksRelevant("lol see you at 6", false));

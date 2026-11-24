import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";

openDatabase(loadConfig().databasePath).close();
console.log("Splitly database migrations applied.");

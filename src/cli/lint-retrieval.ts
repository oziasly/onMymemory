import { generateDecayProposals, generateAnchorProposals, listActivationEvents } from "../core/feedback.js";
import { raiseObservationProposals } from "../core/observation-lint.js";
import { raiseProcedureProposals } from "../core/procedure-lint.js";
import { openDatabase } from "../storage/sqlite.js";
import { optionalNumber, runCli } from "./cli-utils.js";

runCli(() => {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const command = args[0] ?? "help";
  const db = openDatabase();
  try {
    switch (command) {
      case "decay": {
        const inactiveDays = optionalNumber(args[1], 365);
        const lowConfidence = optionalNumber(args[2], 0.4);
        const raised = generateDecayProposals(db, { inactiveDays, lowConfidence });
        return { raised: raised.length, proposals: raised };
      }
      case "anchors": {
        const minCooccurrence = optionalNumber(args[1], 5);
        const raised = generateAnchorProposals(db, { minCooccurrence });
        return { raised: raised.length, suggestions: raised };
      }
      case "events": {
        const limit = optionalNumber(args[1], 50);
        return listActivationEvents(db, limit);
      }
      case "observations": {
        const minEvidence = optionalNumber(args[1], 3);
        const limit = optionalNumber(args[2], 10);
        return raiseObservationProposals(db, { minEvidence, limit });
      }
      case "procedures": {
        const limit = optionalNumber(args[1], 5);
        const minSteps = optionalNumber(args[2], 3);
        return raiseProcedureProposals(db, { limit, minSteps });
      }
      default:
        return {
          usage: "npm run lint-retrieval -- <decay|anchors|events|observations|procedures> [args]",
          commands: {
            decay: "Raise decay_review proposals for low-confidence/inactive edges. Args: [inactive_days=365] [low_confidence=0.4]",
            anchors: "Raise suggest_anchor proposals for co-activated pairs. Args: [min_cooccurrence=5]",
            events: "List recent activation events. Args: [limit=50]"
          }
        };
    }
  } finally {
    db.close();
  }
});

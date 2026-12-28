import {
  ALPHA_FILE_SENTINEL,
  BETA_FILE_SENTINEL,
  createTwoNodeFixture
} from "./fixture.js";
import { callTool, expectSuccess } from "./helpers.js";

async function main(): Promise<void> {
  const fixture = await createTwoNodeFixture();
  try {
    const tools = await fixture.connection.client.listTools();
    if (tools.tools.length !== 18) {
      throw new Error("Expected the shared 18-tool catalog");
    }
    const health = expectSuccess(
      await callTool(fixture.connection, "bridge_health", {})
    );
    if (health.mode !== "hub" || health.status !== "ok") {
      throw new Error("Hub health was not ok");
    }
    const projects = expectSuccess(
      await callTool(fixture.connection, "list_projects", {})
    );
    if (
      projects.projects.length !== 2 ||
      projects.projects.some((project: any) => !project.available) ||
      projects.partial !== false
    ) {
      throw new Error("Expected two available Hub projects");
    }

    const alphaFile = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-alpha",
        path: "docs/readme.txt"
      })
    );
    const betaFile = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-beta",
        path: "src/beta-marker.txt"
      })
    );
    if (
      alphaFile.text !== ALPHA_FILE_SENTINEL ||
      betaFile.text !== BETA_FILE_SENTINEL
    ) {
      throw new Error("Synthetic file routing sentinel mismatch");
    }

    for (const flow of [
      { projectId: "project-alpha", backend: fixture.backends[0] },
      { projectId: "project-beta", backend: fixture.backends[1] }
    ]) {
      const created = expectSuccess(
        await callTool(fixture.connection, "opencode_create_session", {
          projectId: flow.projectId,
          title: `Synthetic smoke ${flow.projectId}`,
          requestId: `smoke-create-${flow.projectId}`
        })
      );
      const sent = expectSuccess(
        await callTool(fixture.connection, "opencode_send_message", {
          projectId: flow.projectId,
          sessionId: created.session.sessionId,
          text: `Synthetic smoke message for ${flow.projectId}`,
          requestId: `smoke-send-${flow.projectId}`
        })
      );
      flow.backend.deliverUserMessage(
        created.session.sessionId,
        sent.messageId
      );
      flow.backend.completeTurn(created.session.sessionId, {
        assistantText: `Synthetic smoke completion for ${flow.projectId}`,
        outcome: "succeeded"
      });
      const status = expectSuccess(
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: flow.projectId,
          sessionId: created.session.sessionId,
          messageId: sent.messageId
        })
      );
      const messages = expectSuccess(
        await callTool(fixture.connection, "opencode_get_messages", {
          projectId: flow.projectId,
          sessionId: created.session.sessionId
        })
      );
      if (
        status.state !== "succeeded" ||
        messages.messages.length < 2
      ) {
        throw new Error("Synthetic async flow did not complete");
      }
    }

    console.log(
      "PASS: synthetic Hub smoke routed 2 nodes / 2 projects, health/list_projects, file reads and async create/send/status/messages flows (loopback fixtures only)."
    );
  } finally {
    await fixture.close();
  }
}

main().catch(() => {
  console.error("FAIL: synthetic Hub smoke failed");
  process.exitCode = 1;
});

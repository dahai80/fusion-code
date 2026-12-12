import logging
import os
import shlex
import uuid

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

logger = logging.getLogger(__name__)

# TB2 spike S1 adapter (fusion-code#390). fusion-code is a Bun-built CLI; the
# engine (MLX, Metal) stays on the host, so the agent in-container talks to it
# over FUSION_MLX_BASE_URL. The host side must expose a Docker-reachable,
# auth-enforced proxy (see docs/research/tb2-anchor-design.md §3).


class FusionCodeOptions:  # placeholder: extend InstalledAgentOptions in spike
    pass


class FusionCode(BaseInstalledAgent):
    @staticmethod
    def name() -> str:
        return "fusion-code"

    def version(self) -> str | None:
        return os.environ.get("FUSION_CODE_TB2_VERSION", "spike")

    async def install(self, environment: BaseEnvironment) -> None:
        # Task images are minimal; fix-git lacks curl. Same pattern as the
        # built-in claude_code agent.
        await self.ensure_system_dependencies(environment, ("curl", "bash"))
        # The fusion binary is not on a public URL. For the spike it is served
        # by a host-side static server co-located with the engine proxy
        # (FUSION_CODE_TB2_BINARY_URL). Swap to a pinned release artifact
        # before any baseline run; record the sha in trial logs.
        binary_url = os.environ["FUSION_CODE_TB2_BINARY_URL"]
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"curl -fsSL {shlex.quote(binary_url)} -o /tmp/fusion-code && "
                "chmod +x /tmp/fusion-code && "
                "mkdir -p $HOME/.local/bin && "
                "mv /tmp/fusion-code $HOME/.local/bin/fusion-code && "
                "$HOME/.local/bin/fusion-code --version"
            ),
        )
        logger.info("fusion-code binary installed from %s", binary_url)

    def _engine_env(self) -> dict[str, str]:
        env = {
            "FUSION_MLX_BASE_URL": os.environ[
                "FUSION_CODE_TB2_ENGINE_URL"
            ],  # e.g. http://host.docker.internal:11434
            "FUSION_AUTH_TOKEN": os.environ["FUSION_CODE_TB2_ENGINE_KEY"],
            "FUSION_MODEL": os.environ.get(
                "FUSION_CODE_TB2_MODEL", "Qwen3.8-27B-4bit-mtp"
            ),
            # Engine traffic only to the host; nothing else leaves the box.
            "FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        }
        optional = {
            "FUSION_MLX_ROUTE_HEADER": "FUSION_CODE_TB2_ROUTE_HEADER",
            "FUSION_MLX_WINDOW_TOKENS": "FUSION_CODE_TB2_WINDOW",
        }
        for env_name, host_name in optional.items():
            value = os.environ.get(host_name)
            if value:
                env[env_name] = value
        return env

    @with_prompt_template
    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        env = self._engine_env()
        # Pass the instruction through an env var, never inline into the
        # command line: TB2 instructions contain quotes and backticks.
        instruction_var = f"tb2_instruction_{uuid.uuid4().hex}"
        env[instruction_var.upper()] = instruction
        await self.exec_as_agent(
            environment,
            command=(
                'export PATH="$HOME/.local/bin:$PATH"; '
                f'{instruction_var}="${instruction_var.upper()}"; '
                f"unset {instruction_var.upper()}; "
                'printf "%s" "${instruction_var}" | '
                "fusion-code --verbose --output-format=stream-json -p"
            ),
            env=env,
        )

    def populate_context_post_run(self, context: AgentContext) -> None:
        # Spike: metrics land in harbor's own result parsing. Token/wall
        # extraction from fusion-code session transcripts is a follow-up;
        # schema must match the harness-gain row (resolved, wall, tok in/out).
        logger.info(
            "fusion-code trial done: session_id=%s", self.session_id
        )

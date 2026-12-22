import { describe, expect, test } from "bun:test";
import { hasRealOutputTty } from "../../utils/gracefulShutdown.js";

describe("hasRealOutputTty", () => {
    test("uses the saved non-TTY value when stdout is forced into TTY mode", () => {
        const stdout = {
            isTTY: true,
            _originalIsTTY: undefined,
        } as unknown as NodeJS.WriteStream & { _originalIsTTY?: boolean };

        expect(hasRealOutputTty(stdout)).toBe(false);
    });

    test("uses the current TTY value when no original value was saved", () => {
        expect(hasRealOutputTty({ isTTY: true } as NodeJS.WriteStream)).toBe(true);
        expect(hasRealOutputTty({ isTTY: false } as NodeJS.WriteStream)).toBe(false);
    });
});

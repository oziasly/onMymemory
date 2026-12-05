export const name: string;
export const inject: string[];
export function apply(ctx: unknown, config?: Record<string, unknown>): Promise<void>;

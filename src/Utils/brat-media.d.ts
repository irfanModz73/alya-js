export function makeIqcBuffer(input: {
    time?: string;
    baterry?: string | number;
    battery?: string | number;
    carrier?: string;
    text?: string;
    messageText?: string;
} | string, options?: {
    timeout?: number;
    headers?: Record<string, string>;
}): Promise<Buffer>;
export function bratBuffer(text: string, options?: {
    timeout?: number;
    headers?: Record<string, string>;
}): Promise<Buffer>;

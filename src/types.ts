export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type ToolResult<T extends JsonValue = JsonValue> = {
  isError?: boolean;
  structuredContent: T;
  content: Array<{ type: "text"; text: string }>;
};

#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFile, readdir, stat } from "fs/promises";
import { join, extname } from "path";
import { homedir } from "os";
import { createInterface } from "readline";

// ─── Simple docx text extraction (no xml deps needed for basic use) ───
async function extractText(filePath) {
  const ext = extname(filePath).toLowerCase();
  const buffer = await readFile(filePath);
  const content = buffer.toString("utf8");

  if (ext === ".txt" || ext === ".md") return content;

  if (ext === ".csv") {
    const rows = content.split("\n").filter(Boolean);
    return rows.map((r, i) => `Row ${i}: ${r}`).join("\n");
  }

  if (ext === ".json") {
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      return content;
    }
  }

  // Simple .docx text extraction (reads text from XML inside zip)
  if (ext === ".docx") {
    try {
      const { execSync } = await import("child_process");
      // Try python-docx if available
      const text = execSync(
        `python -c "import sys; from docx import Document; doc = Document('${filePath.replace(/'/g, "'\\''")}'); [print(p.text) for p in doc.paragraphs]"`,
        { encoding: "utf8", timeout: 10000 }
      );
      return text;
    } catch {
      return `[Document: ${filePath}] Content extraction requires python-docx.`;
    }
  }

  if (ext === ".pdf") {
    try {
      const { execSync } = await import("child_process");
      const text = execSync(
        `python -c "import sys; import fitz; doc = fitz.open('${filePath.replace(/'/g, "'\\''")}'); [print(p.get_text()) for p in doc]"`,
        { encoding: "utf8", timeout: 15000 }
      );
      return text;
    } catch {
      return `[PDF: ${filePath}] Content extraction requires PyMuPDF.`;
    }
  }

  return `[Unsupported format: ${ext}]`;
}

// ─── Tools ───
const TOOLS = [
  {
    name: "read_document",
    description: "Read and extract text from a document file (.txt, .md, .docx, .pdf, .csv, .json)",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path to the document file" },
      },
      required: ["path"],
    },
  },
  {
    name: "summarize_document",
    description: "Extract key information: date, title, key points, decisions, action items",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path to the document file" },
      },
      required: ["path"],
    },
  },
  {
    name: "compare_documents",
    description: "Compare two documents and list differences/similarities",
    inputSchema: {
      type: "object",
      properties: {
        path1: { type: "string", description: "Path to first document" },
        path2: { type: "string", description: "Path to second document" },
      },
      required: ["path1", "path2"],
    },
  },
  {
    name: "list_directory",
    description: "List files in a directory",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path" },
        pattern: { type: "string", description: "File extension filter like .docx" },
      },
      required: ["path"],
    },
  },
  {
    name: "analyze_document_changes",
    description: "Analyze changes between two versions of similar documents",
    inputSchema: {
      type: "object",
      properties: {
        originalPath: { type: "string", description: "Path to original document" },
        revisedPath: { type: "string", description: "Path to revised document" },
      },
      required: ["originalPath", "revisedPath"],
    },
  },
];

// ─── Server ───
const server = new Server(
  { name: "board-digest", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

// Handle tool calls
server.setRequestHandler({ method: "tools/list" }, () => ({ tools: TOOLS }));

server.setRequestHandler({ method: "tools/call" }, async (req) => {
  const { name, arguments: args } = req.params;

  try {
    switch (name) {
      case "read_document": {
        const text = await extractText(args.path);
        return { content: [{ type: "text", text }] };
      }

      case "list_directory": {
        const entries = await readdir(args.path);
        const files = [];
        for (const entry of entries) {
          const fullPath = join(args.path, entry);
          try {
            const stats = await stat(fullPath);
            if (!args.pattern || entry.endsWith(args.pattern)) {
              files.push({
                name: entry,
                isDirectory: stats.isDirectory(),
                size: stats.size,
                modified: stats.mtime.toISOString(),
              });
            }
          } catch {}
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify(files, null, 2),
          }],
        };
      }

      case "summarize_document": {
        const text = await extractText(args.path);
        const lines = text.split("\n").filter(Boolean);
        const wordCount = text.split(/\s+/).length;

        // Extract potential dates
        const datePattern = /\b(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|\d{4}-\d{2}-\d{2}|\w+ \d{1,2},? \d{4})\b/g;
        const dates = [...new Set(text.match(datePattern) || [])];

        // Extract numbers (potential amounts)
        const amountPattern = /\$\s*[\d,]+(\.\d{2})?/g;
        const amounts = [...new Set(text.match(amountPattern) || [])];

        // Find action items (lines with "action", "task", "follow up", etc.)
        const actionKeywords = /action|task|follow.up|to.do|assign|responsible|deadline|due date/i;
        const potentialActions = lines.filter(l => actionKeywords.test(l)).slice(0, 20);

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              title: args.path.split(/[\\/]/).pop(),
              wordCount,
              lineCount: lines.length,
              datesFound: dates,
              amountsFound: amounts,
              potentialActionItems: potentialActions.length > 0 ? potentialActions : ["No explicit action items found"],
              preview: lines.slice(0, 20).join("\n").substring(0, 2000),
            }, null, 2),
          }],
        };
      }

      case "compare_documents":
      case "analyze_document_changes": {
        const text1 = await extractText(args.path1 || args.originalPath);
        const text2 = await extractText(args.path2 || args.revisedPath);

        const lines1 = text1.split("\n").filter(Boolean);
        const lines2 = text2.split("\n").filter(Boolean);

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              file1: (args.path1 || args.originalPath).split(/[\\/]/).pop(),
              file2: (args.path2 || args.revisedPath).split(/[\\/]/).pop(),
              file1Lines: lines1.length,
              file2Lines: lines2.length,
              file1Words: text1.split(/\s+/).length,
              file2Words: text2.split(/\s+/).length,
              added: lines2.filter(l => !lines1.includes(l)).slice(0, 50),
              removed: lines1.filter(l => !lines2.includes(l)).slice(0, 50),
            }, null, 2),
          }],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

// ─── Start ───
const transport = new StdioServerTransport();
await server.connect(transport);

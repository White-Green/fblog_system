import { getCollection } from "astro:content";

export const prerender = true;

export async function GET() {
  const [articles, authors] = await Promise.all([getCollection("articles"), getCollection("users")]);
  return new Response(
    JSON.stringify({
      articles: articles.map((article) => ({
        slug: article.id.replace(/\.md$/, "").replace(/^\/+|\/+$/g, ""),
        title: article.data.title?.trim() || article.id,
        author: article.data.author || "",
      })),
      authors: authors.map((author) => ({ id: author.id, name: author.data.name })),
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}

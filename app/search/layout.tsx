import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "無添加商品検索｜FOOD CHECKER ごはんなび",
  description: "無添加食品を商品名やカテゴリーから探せる検索ページです。醤油、めんつゆ、お菓子など、気になる食品をキーワードで検索できます。",
  alternates: {
    canonical: "https://checker.gohannavi.com/search",
  },
};

export default function SearchLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <>{children}</>;
}

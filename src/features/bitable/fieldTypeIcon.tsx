/**
 * 字段类型图标（多维表 / 数据表卡记录面板共用）。
 *
 * 单独成文件的原因：数据表卡的记录面板要按字段类型显示图标，但它不能静态 import
 * `bitableCells`（会顺带拉进关系选择器 / 日历 / 色板等重依赖，见 ViewBar 的 lazy 注释）。
 * 图标映射本身只有这一份，`bitableCells` 仍 re-export `FieldTypeIcon`，外部导入不用改。
 */
import {
  ArrowLeftRight, Calendar, CalendarClock, CircleDot, Clock, Gauge, Hash, HelpCircle,
  Image as ImageIcon, Link, Link2, Paperclip, Sparkles, SquareCheck, Star, Tags, TextQuote, Type,
} from "lucide-react";

/** 字段类型图标（未知类型给 HelpCircle）。 */
export function FieldTypeIcon({ type, size = 14 }: { type: string; size?: number }) {
  switch (type) {
    case "text": return <Type size={size} />;
    case "number": return <Hash size={size} />;
    case "select": return <CircleDot size={size} />;
    case "multiSelect": return <Tags size={size} />;
    case "date": return <Calendar size={size} />;
    case "attachment": return <Paperclip size={size} />;
    case "image": return <ImageIcon size={size} />;
    case "boolean": return <SquareCheck size={size} />;
    case "link": return <Link size={size} />;
    case "rating": return <Star size={size} />;
    case "progress": return <Gauge size={size} />;
    case "createdTime": return <CalendarClock size={size} />;
    case "updatedTime": return <Clock size={size} />;
    case "relationOneWay": return <Link2 size={size} />;
    case "relationTwoWay": return <ArrowLeftRight size={size} />;
    case "ai": return <Sparkles size={size} />;
    case "markdown": return <TextQuote size={size} />;
    default: return <HelpCircle size={size} />;
  }
}

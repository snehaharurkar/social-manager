export interface CourseCategory {
  id: string;
  name: string;
  slug: string;
  emoji: string | null;
  description: string | null;
  sort_order: number;
  is_active: boolean;
  course_count: number;
  document_count: number;
}

export interface CatalogCourse {
  id: string;
  category_id: string;
  name: string;
  duration_text: string | null;
  fee_text: string | null;
  page_url: string | null;
  description: string | null;
  knowledge_source_id: string | null;
  knowledge_source_name: string | null;
  sort_order: number;
  is_active: boolean;
}

export interface KnowledgeLink {
  id: string;
  title: string;
  url: string;
  purpose: string | null;
  share_when: string | null;
  keywords: string[];
  platforms: string[] | null;
  category_id: string | null;
  category_name: string | null;
  course_id: string | null;
  course_name: string | null;
  sort_order: number;
  is_active: boolean;
}

export interface CourseCatalog {
  categories: CourseCategory[];
  courses: CatalogCourse[];
  links: KnowledgeLink[];
  sourceCategories: Array<{ source_id: string; category_id: string }>;
}

export interface CatalogCourseInput {
  categoryId?: string;
  name?: string;
  durationText?: string | null;
  feeText?: string | null;
  pageUrl?: string | null;
  description?: string | null;
  knowledgeSourceId?: string | null;
  isActive?: boolean;
}

export interface KnowledgeLinkInput {
  title?: string;
  url?: string;
  purpose?: string | null;
  shareWhen?: string | null;
  keywords?: string[];
  platforms?: string[] | null;
  categoryId?: string | null;
  courseId?: string | null;
  isActive?: boolean;
}

// Databasens typer för de tabeller appen använder (documents och profiles).
// Utdrag ur `supabase gen types typescript` för projektet; databasen delas med andra appar,
// så deras tabeller är utelämnade. Uppdatera härifrån när tabellerna ändras.

export type Database = {
  __InternalSupabase: {
    PostgrestVersion: "14.17";
  };
  public: {
    Tables: {
      documents: {
        Row: {
          content_html: string;
          content_text: string;
          deleted_at: string | null;
          id: string;
          mode: string;
          owner_id: string;
          tag: string | null;
          title: string;
          updated_at: string;
        };
        Insert: {
          content_html?: string;
          content_text?: string;
          deleted_at?: string | null;
          id?: string;
          mode?: string;
          owner_id?: string;
          tag?: string | null;
          title?: string;
          updated_at?: string;
        };
        Update: {
          content_html?: string;
          content_text?: string;
          deleted_at?: string | null;
          id?: string;
          mode?: string;
          owner_id?: string;
          tag?: string | null;
          title?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      profiles: {
        Row: {
          approved: boolean;
          created_at: string;
          email: string | null;
          id: string;
          is_admin: boolean;
        };
        Insert: {
          approved?: boolean;
          created_at?: string;
          email?: string | null;
          id: string;
          is_admin?: boolean;
        };
        Update: {
          approved?: boolean;
          created_at?: string;
          email?: string | null;
          id?: string;
          is_admin?: boolean;
        };
        Relationships: [];
      };
    };
    Views: { [_ in never]: never };
    Functions: { [_ in never]: never };
    Enums: { [_ in never]: never };
    CompositeTypes: { [_ in never]: never };
  };
};

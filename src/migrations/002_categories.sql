CREATE TABLE expense_categories (code TEXT PRIMARY KEY) STRICT;

INSERT INTO expense_categories (code) VALUES
  ('groceries'), ('housing'), ('utilities'), ('dining'), ('transport'),
  ('travel'), ('health'), ('pets'), ('leisure'), ('household'), ('other'),
  ('gifts'), ('internet'), ('phone');

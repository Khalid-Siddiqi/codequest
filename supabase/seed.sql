-- Optional sample questions for the Question Bank.
-- Run once in the Supabase SQL Editor (or automatically by `supabase db reset` locally).

with q as (
  insert into public.questions
    (title, topic, language, max_marks, description, instructions, starter_code, sample_input, sample_output)
  values
  (
    'Sum of Two Integers', 'Basics', 'c', 5,
    'Write a C program that reads two integers from standard input and prints their sum.',
    'Print only the sum followed by a newline. Do not print prompts such as "Enter a number".',
    E'#include <stdio.h>\n\nint main(void)\n{\n    int a, b;\n    /* read a and b, print a + b */\n\n    return 0;\n}\n',
    '2 3', '5'
  ),
  (
    'Factorial Using a Loop', 'Loops', 'c', 10,
    'Read a non-negative integer n (0 <= n <= 20) and print n! (n factorial).',
    'Use a loop, not recursion. Use an appropriate integer type for large results.',
    E'#include <stdio.h>\n\nint main(void)\n{\n\n    return 0;\n}\n',
    '5', '120'
  ),
  (
    'Shapes with Polymorphism', 'Polymorphism', 'cpp', 20,
    E'Create an abstract class Shape with a pure virtual function area().\nDerive Rectangle and Circle from Shape.\n\nThe program reads: a line "R w h" or "C r" (one shape per line, first line is the count n).\nPrint the area of each shape with 2 decimal places, one per line.',
    'Marks are awarded for correct use of inheritance, encapsulation (private data members) and virtual functions, not only for the output.',
    E'#include <iostream>\n#include <iomanip>\nusing namespace std;\n\n// TODO: class Shape, Rectangle, Circle\n\nint main()\n{\n\n    return 0;\n}\n',
    E'2\nR 2 3\nC 1', E'6.00\n3.14'
  ),
  (
    'Even or Odd', 'Basics', 'python', 5,
    'Read one integer n and print Even if it is even, otherwise print Odd.',
    'Print exactly Even or Odd (capital first letter). Do not print prompts.',
    E'# Read the input with input() and print the answer with print().\nn = int(input())\n',
    '4', 'Even'
  ),
  (
    'Largest Number in a List', 'Lists', 'python', 10,
    'One line contains integers separated by spaces. Print the largest of them.',
    'Do not use the built-in max() function: find the largest value with a loop.',
    E'numbers = list(map(int, input().split()))\n\n',
    '3 9 2', '9'
  )
  returning id, title
)
insert into public.question_test_cases (question_id, position, input, expected_output)
select q.id, t.position, t.input, t.expected_output
from q
join (values
  ('Sum of Two Integers', 0, '10 20', '30'),
  ('Sum of Two Integers', 1, '-7 7', '0'),
  ('Factorial Using a Loop', 0, '0', '1'),
  ('Factorial Using a Loop', 1, '10', '3628800'),
  ('Factorial Using a Loop', 2, '20', '2432902008176640000'),
  ('Shapes with Polymorphism', 0, E'3\nR 1 1\nC 2\nR 4 2.5', E'1.00\n12.57\n10.00'),
  ('Even or Odd', 0, '0', 'Even'),
  ('Even or Odd', 1, '7', 'Odd'),
  ('Even or Odd', 2, '-3', 'Odd'),
  ('Largest Number in a List', 0, '-5 -1 -7', '-1'),
  ('Largest Number in a List', 1, '42', '42'),
  ('Largest Number in a List', 2, '1 100 99 100', '100')
) as t(title, position, input, expected_output) on t.title = q.title;

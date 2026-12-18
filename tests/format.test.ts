// Usage: npm run test:format
import { formatCLike } from '../src/lib/format.ts';

const input = `class Shape {
public:
virtual double area() const = 0;
};
int main() {
const char *s = "{ not a brace }";
for (int i = 0; i < 3; i++) {
if (i > 1) {
x(); }
}
return 0;
}`;
const expected = `class Shape {
public:
    virtual double area() const = 0;
};
int main() {
    const char *s = "{ not a brace }";
    for (int i = 0; i < 3; i++) {
        if (i > 1) {
            x(); }
    }
    return 0;
}`;
const out = formatCLike(input);
if (out !== expected) {
  console.error('FAIL: formatter output differs\n' + out);
  process.exit(1);
}
if (formatCLike(out) !== out) {
  console.error('FAIL: formatter is not idempotent');
  process.exit(1);
}
console.log('formatter: 2 passed');

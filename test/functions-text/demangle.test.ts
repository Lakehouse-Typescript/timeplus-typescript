import assert from "node:assert/strict";
import { test } from "node:test";
import { demangle } from "../../src/common/demangle/index.ts";

// What Proton gives for these.
const names: Record<string, string> = {
	_Z1fv: "f()",
	_ZN1A1BIiJcdEEC2ERKS1_: "A::B<int, char, double>::B(A::B<int, char, double> const&)",
	_ZNSt6vectorIiSaIiEE9push_backEOi: "std::vector<int, std::allocator<int>>::push_back(int&&)",
	_ZNSsD1Ev: "std::basic_string<char, std::char_traits<char>, std::allocator<char>>::~basic_string()",
	_ZTV1A: "vtable for A",
	_ZThn8_N1A1fEv: "non-virtual thunk to A::f()",
	"_Z1fv.cold": "f() (.cold)",
	_ZNK1AcvT_IiEEv: "A::operator int<int>() const",
	_Z1fPFivEPA3_iM1AFvvE: "f(int (*)(), int (*) [3], void (A::*)())",
	_Z1fILin3ELb1EEvv: "void f<-3, true>()",
	_Z1fILd3ff8000000000000EEvv: "void f<0x1.8p+0>()",
	_ZZ1fvENKUlT_E_clIiEEDaS_: "auto f()::'lambda'(auto)::operator()<int>(auto) const",
	_Z1fIiEDTplfp_Li1EET_: "decltype(fp + 1) f<int>(int)",
	_Z1fIJicEEvDpT_: "void f<int, char>(int, char)",
	_ZN12_GLOBAL__N_11xE: "(anonymous namespace)::x",
	a: "signed char",
};

test("names of symbols", () => {
	for (const [symbol, name] of Object.entries(names)) assert.equal(demangle(symbol), name, symbol);
});

test("texts that are no symbols", () => {
	for (const text of ["", "abc", "_Z", "_Z1", "_Z1fS_", "_Z1fv?", "main"]) assert.equal(demangle(text), undefined, text);
});

test("short symbols cannot stand for endless names", () => {
	let symbol = "_Z1f1AIiiE";
	for (let i = 0; i < 40; i++) {
		const reference = i === 0 ? "S0_" : `S${i.toString(36).toUpperCase()}_`;
		symbol += `S_I${reference}${reference}E`;
	}
	assert.equal(demangle(symbol), undefined);
});

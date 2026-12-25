;; Writes $count decimal numbers one behind the other to $o. They are signed integers of 64 bits without their point, which is in front of
;; the last $scale digits, 1 to 18. Zeros at the end, and then the point, are left out if $zeros is 0. The end of each goes to $ends, counted
;; from the first $o, and the last one is the result. Up to 24 bytes behind the output may be written to.
(func $decimals_write (export "decimals_write") (param $from i32) (param $count i32) (param $scale i32) (param $zeros i32) (param $ends i32) (param $o i32) (result i32)
	(local $first i32) (local $last i32) (local $left i32) (local $unit i64) (local $fill i64) (local $value i64) (local $whole i64)
	(local $part i64)
	(local.set $first (local.get $o))
	(local.set $last (i32.add (local.get $from) (i32.shl (local.get $count) (i32.const 3))))
	(local.set $unit (i64.const 1))
	(local.set $left (local.get $scale))
	(loop $power
		(local.set $unit (i64.mul (local.get $unit) (i64.const 10)))
		(local.set $left (i32.sub (local.get $left) (i32.const 1)))
		(br_if $power (local.get $left)))
	(local.set $fill (i64.div_u (i64.const 1000000000000000000) (local.get $unit)))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $from) (local.get $last)))
			(local.set $value (i64.load (local.get $from)))
			(if (i32.wrap_i64 (i64.shr_u (local.get $value) (i64.const 63))) (then
				(i32.store8 (local.get $o) (i32.const 45))
				(local.set $o (i32.add (local.get $o) (i32.const 1)))
				(local.set $value (i64.sub (i64.const 0) (local.get $value)))))
			(local.set $whole (i64.div_u (local.get $value) (local.get $unit)))
			(local.set $value (i64.sub (local.get $value) (i64.mul (local.get $whole) (local.get $unit))))
			(local.set $o (call $integer_text (local.get $whole) (local.get $o)))
			(if (i32.or (local.get $zeros) (i32.eqz (i64.eqz (local.get $value)))) (then
				;; 18 digits, of which only the first ones count
				(local.set $value (i64.mul (local.get $value) (local.get $fill)))
				(i32.store8 (local.get $o) (i32.const 46))
				(local.set $part (i64.div_u (local.get $value) (i64.const 10000000000)))
				(i64.store offset=1 (local.get $o) (i64.or (call $eight_digits (local.get $part)) (i64.const 0x3030303030303030)))
				(if (i32.gt_u (local.get $scale) (i32.const 8)) (then
					(local.set $value (i64.sub (local.get $value) (i64.mul (local.get $part) (i64.const 10000000000))))
					(local.set $part (i64.div_u (local.get $value) (i64.const 100)))
					(i64.store offset=9 (local.get $o) (i64.or (call $eight_digits (local.get $part)) (i64.const 0x3030303030303030)))
					(local.set $value (i64.sub (local.get $value) (i64.mul (local.get $part) (i64.const 100))))
					(i64.store offset=17 (local.get $o) (i64.or
						(call $eight_digits (i64.mul (local.get $value) (i64.const 1000000)))
						(i64.const 0x3030303030303030)))))
				(local.set $o (i32.add (i32.add (local.get $o) (i32.const 1)) (local.get $scale)))
				(if (i32.eqz (local.get $zeros)) (then
					(loop $strip
						(local.set $o (i32.sub (local.get $o) (i32.const 1)))
						(br_if $strip (i32.eq (i32.load8_u (local.get $o)) (i32.const 48))))
					(local.set $o (i32.add (local.get $o) (i32.const 1)))))))
			(i32.store (local.get $ends) (i32.sub (local.get $o) (local.get $first)))
			(local.set $ends (i32.add (local.get $ends) (i32.const 4)))
			(local.set $from (i32.add (local.get $from) (i32.const 8)))
			(br $next)))
	(i32.sub (local.get $o) (local.get $first)))

<?php
namespace App\Billing;

require_once 'lib/helpers.php';

function format_total($n)
{
    return helper_round($n);
}

class Cart
{
    private $items = [];

    public function add($item)
    {
        $this->items[] = $item;
        $this->log("added");
        return self::total($this->items);
    }

    public static function total($items)
    {
        return Money::sum($items);
    }

    private function log($m)
    {
        echo format_total(strlen($m));
    }
}

class Store
{
    public function save($m)
    {
        echo $m;
    }
}

function checkout()
{
    $cart = new Cart();
    $cart->add(1);
    $store = new Store();
    $store->save("x");
}
